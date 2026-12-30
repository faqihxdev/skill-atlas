import { existsSync, readFileSync } from "node:fs";
import path from "node:path";

/**
 * Where this file runs from: `dist/` for the published `cli.mjs`, the app's resource folder in the
 * desktop app, or `src/cli/` when run as TypeScript in this repository.
 */
const HERE = import.meta.dirname;

/** Set by `scripts/build-cli.mjs`; read from package.json when running from source. */
declare const __SKILL_ATLAS_VERSION__: string | undefined;
declare const __SKILL_ATLAS_COMMIT__: string | null | undefined;

function versionFromPackage(): string {
  for (let dir = HERE; ; dir = path.dirname(dir)) {
    const file = path.join(dir, "package.json");
    if (existsSync(file)) {
      const parsed: unknown = JSON.parse(readFileSync(file, "utf8"));
      if (typeof parsed === "object" && parsed !== null && "version" in parsed) {
        return String(parsed.version);
      }
    }
    if (path.dirname(dir) === dir) return "0.0.0";
  }
}

export const VERSION =
  typeof __SKILL_ATLAS_VERSION__ === "string" ? __SKILL_ATLAS_VERSION__ : versionFromPackage();

export const BUILD_COMMIT: string | null =
  typeof __SKILL_ATLAS_COMMIT__ === "string" ? __SKILL_ATLAS_COMMIT__ : null;

/** Bumped when `/api/health`, `instance.json` or the ready line change incompatibly. */
export const API_VERSION = 1;

function firstWith(candidates: readonly string[], file: string): string | null {
  return candidates.find((dir) => existsSync(path.join(dir, file))) ?? null;
}

/**
 * The built UI. Next to the bundle first, then this repository's `dist/web`, then a `dist/` left by
 * a build from before the UI moved into `dist/web`.
 */
export function findWebDir(explicit: string | undefined): string | null {
  if (explicit !== undefined) {
    return firstWith([path.resolve(explicit), path.resolve(explicit, "web")], "index.html");
  }
  return firstWith(
    [
      path.join(HERE, "web"),
      path.resolve(HERE, "../../dist/web"),
      path.resolve(HERE, "../../dist"),
    ],
    "index.html",
  );
}

/** The bundled `skills/skill-atlas-setup` folder. */
export function findSkillDir(): string | null {
  const dir = firstWith(
    [
      path.join(HERE, "skills"),
      path.resolve(HERE, "../skills"),
      path.resolve(HERE, "../../skills"),
    ],
    path.join("skill-atlas-setup", "SKILL.md"),
  );
  return dir === null ? null : path.join(dir, "skill-atlas-setup");
}

/** This CLI's own file, which autostart runs. */
export const CLI_FILE = import.meta.filename;

/** An `npx` run lives in a cache that npm may clear, so autostart must not point at it. */
export function runsFromNpxCache(file: string = CLI_FILE): boolean {
  return /[\\/]_npx[\\/]/.test(file);
}

/** Shortens a path under the home folder to `~/…` for output that people paste around. */
export function tilde(file: string, home: string): string {
  const relative = path.relative(home, file);
  if (relative === "" || relative.startsWith("..") || path.isAbsolute(relative)) return file;
  return `~/${relative.split(path.sep).join("/")}`;
}
