import { statSync, watch, type FSWatcher } from "node:fs";
import path from "node:path";
import { foldCase, isInside, pathKey } from "../shared/files.ts";
import { reportError, reportUnlessMissing } from "../shared/log.ts";
import type { ScanPlan } from "../shared/model.ts";

const IGNORED = /(^|[\\/])(node_modules|\.git|\.venv|__pycache__|dist)([\\/]|$)/;

interface WatchedEntry {
  watcher: FSWatcher;
  ino: bigint | null;
}

interface WatchOptions {
  recursive: boolean;
  accept?: (name: string) => boolean;
  /** Runs on rename events to re-attach replaced child folders; returns true if handled. */
  onRename?: (name: string) => boolean;
  /** Runs instead of the change callback, for files that need a closer look first. */
  onEvent?: () => void;
}

/** What to do when something in a watched folder changes. */
type WatchKind = "change" | "probe" | "config" | { workspace: string };

/** One folder the watcher follows, built from the scan plan so that nothing is hard-coded here. */
export interface WatchSpec {
  path: string;
  recursive: boolean;
  /** File names inside the folder that matter; every name when left out. */
  accept?: readonly string[];
  /** Skip `mcp/` except its README, as the hub does. */
  hubFilter?: boolean;
  /** Child folders to watch again when they are replaced. */
  children?: readonly string[];
  kind: WatchKind;
}

export interface WatchHandlers {
  /** `~/.claude.json` changed; rescan only if its servers did. */
  probe?: () => void;
  /** config.json changed on disk. */
  config?: () => void;
  workspace?: (id: string) => void;
}

const keyOf = (target: string): string => pathKey(target);

/** The folders a scan plan reads, as the watcher follows them. */
export function watchSpecsFor(plan: ScanPlan, configFile: string | null): WatchSpec[] {
  const { roots, hub } = plan;
  const specs: WatchSpec[] = [];
  const recursive = hub ? [hub.dir] : [];
  if (hub) specs.push({ path: hub.dir, recursive: true, hubFilter: true, kind: "change" });
  const inRecursive = (dir: string) =>
    recursive.some((root) => pathKey(root) === pathKey(dir) || isInside(root, dir));
  for (const root of plan.skillRoots) {
    if (inRecursive(root.path)) continue;
    const deep = root.origin === "config";
    specs.push({ path: root.path, recursive: deep, kind: "change" });
    if (deep) recursive.push(root.path);
  }
  for (const dirs of Object.values(plan.providerSkillDirs)) {
    for (const dir of dirs) {
      if (!inRecursive(dir)) specs.push({ path: dir, recursive: false, kind: "change" });
    }
  }
  for (const dir of [...plan.notesDirs, ...plan.toolsDirs]) {
    if (!inRecursive(dir.path)) {
      specs.push({ path: dir.path, recursive: true, kind: "change" });
    }
  }
  const homeDir = path.dirname(roots.claudeJson);
  const opencodeParent = path.dirname(roots.opencodeDir);
  specs.push(
    {
      path: roots.claudeDir,
      recursive: false,
      accept: ["CLAUDE.md"],
      children: ["skills", "rules"],
      kind: "change",
    },
    { path: path.join(roots.claudeDir, "rules"), recursive: false, kind: "change" },
    {
      path: roots.geminiDir,
      recursive: false,
      accept: ["GEMINI.md", "AGENTS.md", "settings.json"],
      children: ["config", "skills"],
      kind: "change",
    },
    { path: path.join(roots.geminiDir, "config"), recursive: false, kind: "change" },
    {
      path: roots.codexDir,
      recursive: false,
      accept: ["AGENTS.md", "AGENTS.override.md", "config.toml"],
      children: ["skills"],
      kind: "change",
    },
    {
      path: roots.opencodeDir,
      recursive: false,
      accept: ["opencode.json", "opencode.jsonc", "AGENTS.md"],
      children: ["skills"],
      kind: "change",
    },
    {
      path: roots.cursorDir,
      recursive: false,
      accept: ["mcp.json"],
      children: ["skills"],
      kind: "change",
    },
    // Claude Code rewrites ~/.claude.json all the time; only a change to its servers counts.
    // Also watch for newly created provider or hub folders on an empty machine.
    {
      path: homeDir,
      recursive: false,
      accept: [path.basename(roots.claudeJson)],
      children: [".agents", ".claude", ".codex", ".cursor", ".gemini", ".config"],
      kind: "probe",
    },
  );
  if (!inRecursive(opencodeParent)) {
    specs.push({
      path: opencodeParent,
      recursive: false,
      accept: [],
      children: [path.basename(roots.opencodeDir)],
      kind: "change",
    });
  }
  if (configFile) {
    specs.push({
      path: path.dirname(configFile),
      recursive: false,
      accept: [path.basename(configFile)],
      kind: "config",
    });
  }
  return specs;
}

function dirInode(target: string): bigint | null {
  try {
    return statSync(target, { bigint: true }).ino;
  } catch {
    return null;
  }
}

/**
 * On Windows, deleting a watched folder leaves ReadDirectoryChangesW spinning on rename events
 * whose filename is the folder's own `\\?\...` path rather than emitting an error.
 */
function isSelfDeleted(event: string, filename: string | null): boolean {
  return (
    event === "rename" &&
    filename !== null &&
    (filename.startsWith("\\\\?\\") || path.isAbsolute(filename))
  );
}

/**
 * Calls `onChange` when something the atlas shows may have changed. Provider folders such as
 * ~/.claude churn constantly, so only their instruction file and skills folder are followed.
 */
export class Watcher {
  private readonly watchers = new Map<string, WatchedEntry>();
  private readonly rootSpecs = new Map<
    string,
    { target: string; options: WatchOptions; signature: string }
  >();
  private readonly linkedKeys = new Set<string>();
  private readonly parentKeys = new Set<string>();
  private readonly parentChildren = new Map<string, Set<string>>();
  private linkedTargets: string[] = [];
  private covered: string[] = [];
  private readonly onChange: () => void;
  private readonly handlers: WatchHandlers;

  constructor(onChange: () => void, handlers: WatchHandlers = {}) {
    this.onChange = onChange;
    this.handlers = handlers;
  }

  private drop(key: string): void {
    const entry = this.watchers.get(key);
    if (!entry) return;
    this.watchers.delete(key);
    entry.watcher.close();
  }

  private refreshLinuxRecursiveRoots(): void {
    if (process.platform !== "linux") return;
    // On Linux, Node's recursive fs.watch follows symlinks and keeps an inotify watch on a
    // moved-away target inode if the replacement arrives before IN_MOVE_SELF is processed.
    for (const spec of this.rootSpecs.values()) {
      if (spec.options.recursive) this.ensureAttached(spec.target, spec.options, true);
    }
  }

  private ensureAttached(target: string, options: WatchOptions, force = false): void {
    const key = keyOf(target);
    const ino = dirInode(target);
    const current = this.watchers.get(key);
    if (ino === null) {
      if (current) {
        this.drop(key);
        if (this.linkedKeys.has(key)) this.refreshLinuxRecursiveRoots();
      }
      return;
    }
    if (!force && current && current.ino === ino) return;
    const replaced = current !== undefined && current.ino !== ino;
    if (current) this.drop(key);

    try {
      const fire = options.onEvent ?? this.onChange;
      const watcher = watch(target, { recursive: options.recursive }, (event, filename) => {
        if (this.watchers.get(key)?.watcher !== watcher) return;
        const selfDeleted =
          isSelfDeleted(event, filename) ||
          (event === "rename" &&
            filename !== null &&
            foldCase(filename) === foldCase(path.basename(target)) &&
            dirInode(target) !== ino);
        if (selfDeleted) {
          this.drop(key);
          if (this.parentKeys.has(key) || this.linkedKeys.has(key)) this.syncLinked();
          this.onChange();
          return;
        }
        const name = filename ?? "";
        if (event === "rename") {
          const handledBySpec = options.onRename?.(name) ?? false;
          const handledByAncestor =
            !this.parentKeys.has(key) &&
            (this.parentChildren.get(key)?.has(foldCase(name)) ?? false);
          if (handledByAncestor) this.syncLinked();
          if (handledBySpec || handledByAncestor) {
            this.onChange();
            return;
          }
        }
        if (IGNORED.test(name)) return;
        if (options.accept && !options.accept(name)) return;
        fire();
      });
      watcher.on("error", (error) => {
        if (this.watchers.get(key)?.watcher !== watcher) return;
        reportError("watch", error, { folder: target });
        this.drop(key);
        if (this.parentKeys.has(key) || this.linkedKeys.has(key)) this.syncLinked();
      });
      this.watchers.set(key, { watcher, ino });
      if (replaced && this.linkedKeys.has(key)) this.refreshLinuxRecursiveRoots();
    } catch (error) {
      reportUnlessMissing("watch", error, { folder: target });
    }
  }

  private optionsFor(spec: WatchSpec): WatchOptions {
    const accept = spec.accept ? new Set(spec.accept.map((name) => foldCase(name))) : null;
    const children = new Map((spec.children ?? []).map((name) => [foldCase(name), name]));
    const kind = spec.kind;
    let onEvent: (() => void) | undefined;
    if (kind === "probe") onEvent = this.handlers.probe;
    else if (kind === "config") onEvent = this.handlers.config;
    else if (typeof kind === "object") {
      const handler = this.handlers.workspace;
      onEvent = handler ? () => handler(kind.workspace) : undefined;
    }
    return {
      recursive: spec.recursive,
      ...(spec.hubFilter
        ? { accept: (name: string) => !/^mcp[\\/]/i.test(name) || /readme\.md$/i.test(name) }
        : accept
          ? { accept: (name: string) => accept.has(foldCase(name)) }
          : {}),
      ...(children.size > 0
        ? {
            onRename: (name: string) => {
              const child = children.get(foldCase(name));
              if (!child) return false;
              const childPath = path.join(spec.path, child);
              const existing = this.rootSpecs.get(keyOf(childPath));
              if (existing) this.ensureAttached(childPath, existing.options);
              return true;
            },
          }
        : {}),
      ...(onEvent ? { onEvent } : {}),
    };
  }

  private mergeOptions(group: readonly WatchSpec[]): WatchOptions {
    const first = group[0];
    if (!first) return { recursive: false };
    if (group.length === 1) return this.optionsFor(first);
    const items = group.map((spec) => this.optionsFor(spec));
    let lastMatched: WatchOptions[] = [];
    return {
      recursive: items.some((item) => item.recursive),
      onRename: (name) => {
        let handled = false;
        for (const item of items) {
          if (item.onRename?.(name)) handled = true;
        }
        return handled;
      },
      accept: (name) => {
        lastMatched = items.filter(
          (item) => (item.recursive || !/[\\/]/.test(name)) && (!item.accept || item.accept(name)),
        );
        return lastMatched.length > 0;
      },
      onEvent: () => {
        let firedDefault = false;
        for (const item of lastMatched) {
          if (item.onEvent) {
            item.onEvent();
          } else if (!firedDefault) {
            firedDefault = true;
            this.onChange();
          }
        }
        lastMatched = [];
      },
    };
  }

  /** Follows exactly these folders: new ones are attached, ones no longer wanted are dropped. */
  reconfigure(specs: readonly WatchSpec[]): void {
    const grouped = new Map<string, { target: string; specs: WatchSpec[] }>();
    for (const spec of specs) {
      const resolved = path.resolve(spec.path);
      const key = keyOf(resolved);
      const existing = grouped.get(key);
      if (existing) existing.specs.push(spec);
      else grouped.set(key, { target: resolved, specs: [spec] });
    }
    const wanted = new Map<string, { target: string; options: WatchOptions; signature: string }>();
    for (const [key, entry] of grouped) {
      wanted.set(key, {
        target: entry.target,
        options: this.mergeOptions(entry.specs),
        signature: JSON.stringify(entry.specs.map((spec) => ({ ...spec, path: null }))),
      });
    }
    for (const key of [...this.rootSpecs.keys()]) {
      if (!wanted.has(key)) {
        this.rootSpecs.delete(key);
        this.drop(key);
      }
    }
    for (const [key, spec] of wanted) {
      const before = this.rootSpecs.get(key);
      if (before?.signature === spec.signature) {
        this.ensureAttached(before.target, before.options);
        continue;
      }
      this.rootSpecs.set(key, spec);
      if (before) this.drop(key);
      this.ensureAttached(spec.target, spec.options);
    }
    this.covered = specs.filter((spec) => spec.recursive).map((spec) => path.resolve(spec.path));
    if (this.linkedTargets.length > 0) this.syncLinked();
  }

  /** Linked skill folders live outside the agents folder and need their own watch. */
  follow(folders: string[]): void {
    this.linkedTargets = folders.map((folder) => path.resolve(folder));
    this.syncLinked();
  }

  private syncLinked(): void {
    for (const spec of this.rootSpecs.values()) {
      this.ensureAttached(spec.target, spec.options);
    }

    const nextLinked = new Map<string, string>();
    for (const resolved of this.linkedTargets) {
      const key = keyOf(resolved);
      if (this.rootSpecs.has(key)) continue;
      if (this.covered.some((root) => isInside(root, resolved))) continue;
      nextLinked.set(key, resolved);
    }

    for (const key of [...this.linkedKeys]) {
      if (!nextLinked.has(key)) {
        this.drop(key);
        this.linkedKeys.delete(key);
      }
    }

    // Watch each linked folder's parent, climbing to the nearest existing ancestor when missing so
    // recreating deleted intermediate folders heals the watch automatically.
    const nextParentChildren = new Map<string, Set<string>>();
    const nextOwnParents = new Map<string, string>();
    for (const [, childPath] of nextLinked) {
      let watchedChild = childPath;
      let ancestor = path.dirname(watchedChild);
      while (ancestor !== watchedChild && dirInode(ancestor) === null) {
        watchedChild = ancestor;
        ancestor = path.dirname(watchedChild);
      }
      if (ancestor === watchedChild) continue;
      const ancestorKey = keyOf(ancestor);
      if (nextLinked.has(ancestorKey)) continue;
      if (this.covered.some((root) => isInside(root, ancestor))) continue;
      let children = nextParentChildren.get(ancestorKey);
      if (!children) {
        children = new Set();
        nextParentChildren.set(ancestorKey, children);
      }
      children.add(foldCase(path.basename(watchedChild)));
      if (!this.rootSpecs.has(ancestorKey)) nextOwnParents.set(ancestorKey, ancestor);
    }

    this.parentChildren.clear();
    for (const [parentKey, children] of nextParentChildren) {
      this.parentChildren.set(parentKey, children);
    }

    for (const parentKey of [...this.parentKeys]) {
      if (!nextOwnParents.has(parentKey)) {
        this.drop(parentKey);
        this.parentKeys.delete(parentKey);
      }
    }

    for (const [parentKey, dir] of nextOwnParents) {
      this.parentKeys.add(parentKey);
      this.ensureAttached(dir, {
        recursive: false,
        accept: () => false,
        onRename: (name) => {
          if (!this.parentChildren.get(parentKey)?.has(foldCase(name))) return false;
          this.syncLinked();
          return true;
        },
      });
    }

    for (const [childKey, childPath] of nextLinked) {
      this.linkedKeys.add(childKey);
      this.ensureAttached(childPath, { recursive: true });
    }
  }

  close(): void {
    for (const entry of this.watchers.values()) entry.watcher.close();
    this.watchers.clear();
    this.rootSpecs.clear();
    this.linkedKeys.clear();
    this.parentKeys.clear();
    this.parentChildren.clear();
    this.linkedTargets = [];
    this.covered = [];
  }
}
