import fs from "node:fs/promises";
import path from "node:path";
import type { AtlasConfig } from "../../../shared/config.ts";
import { exists, expandTilde, folderOverlap, leadsTooBroad } from "../../shared/files.ts";
import type { ConfigCheck, WriteResult } from "./store.ts";

/** Files or folders that say a folder is a project an agent may start in. */
export const PROJECT_MARKERS = [
  ".git",
  "AGENTS.md",
  "CLAUDE.md",
  "GEMINI.md",
  ".claude",
  ".cursor",
  ".agents",
  ".codex",
  ".gemini",
  ".mcp.json",
];

export interface CheckContext {
  home: string;
  dataDir: string;
  /** Workspaces named on the command line, which a default workspace may also name. */
  runWorkspaceIds?: readonly string[];
}

function refuse(field: string, error: string): WriteResult {
  return { ok: false, status: 400, error, field };
}

/**
 * A folder a setting may name: real, not a whole drive or home, and clear of the data folder,
 * also when a link leads there.
 */
async function checkFolder(
  ctx: CheckContext,
  raw: string,
  field: string,
  options: { recursive: boolean; file?: boolean },
): Promise<WriteResult | null> {
  const abs = expandTilde(raw, ctx.home);
  if (!path.isAbsolute(abs)) return refuse(field, "Use an absolute path");
  if (await leadsTooBroad(abs, ctx.home)) {
    return refuse(field, "That is a whole drive or your home folder. Pick a folder inside it.");
  }
  const stat = await fs.stat(abs).catch(() => null);
  if (!stat) return refuse(field, "No such folder");
  if (options.file ? !stat.isFile() : !stat.isDirectory()) {
    return refuse(field, options.file ? "That is not a file" : "That is not a folder");
  }
  const overlap = await folderOverlap(abs, ctx.dataDir);
  if (overlap === "same" || overlap === "inside") {
    return refuse(field, "That is Skill Atlas's own data folder");
  }
  if (options.recursive && overlap === "contains") {
    return refuse(field, "Skill Atlas's data folder is inside it");
  }
  return null;
}

/**
 * The checks every config write passes beyond the schema: folders it adds exist and are safe to
 * read, workspaces look like projects, and the default workspace is one that exists.
 */
export function configChecks(ctx: CheckContext): ConfigCheck {
  return async (next: AtlasConfig, previous: AtlasConfig) => {
    const added = (now: readonly string[] | undefined, before: readonly string[] | undefined) =>
      (now ?? []).filter((item) => !(before ?? []).includes(item));
    const roots = next.roots ?? {};
    const was = previous.roots ?? {};
    if (typeof roots.hub === "string" && roots.hub !== was.hub) {
      const problem = await checkFolder(ctx, roots.hub, "roots.hub", { recursive: true });
      if (problem) return problem;
    }
    for (const key of ["skills", "notes", "tools"] as const) {
      for (const raw of added(roots[key], was[key])) {
        const problem = await checkFolder(ctx, raw, `roots.${key}`, { recursive: true });
        if (problem) return problem;
      }
    }
    for (const key of ["registry", "syncList"] as const) {
      const value = roots[key];
      if (typeof value === "string" && value !== was[key]) {
        const problem = await checkFolder(ctx, value, `roots.${key}`, {
          recursive: false,
          file: true,
        });
        if (problem) return problem;
      }
    }
    const before = new Map((previous.workspaces ?? []).map((entry) => [entry.id, entry.path]));
    for (const entry of next.workspaces ?? []) {
      if (before.get(entry.id) === entry.path) continue;
      const field = `workspaces.${entry.id}`;
      const problem = await checkFolder(ctx, entry.path, field, { recursive: false });
      if (problem) return problem;
      const abs = expandTilde(entry.path, ctx.home);
      const markers = await Promise.all(
        PROJECT_MARKERS.map((name) => exists(path.join(abs, name))),
      );
      if (!markers.some(Boolean)) {
        return refuse(
          field,
          "That folder has no .git, AGENTS.md, CLAUDE.md or agent folder, so no agent would treat it as a project",
        );
      }
    }
    const wanted = next.preferences?.defaultWorkspace;
    if (
      wanted !== undefined &&
      wanted !== "global" &&
      !(next.workspaces ?? []).some((entry) => entry.id === wanted) &&
      !(ctx.runWorkspaceIds ?? []).includes(wanted)
    ) {
      return refuse("preferences.defaultWorkspace", "No workspace has that ID");
    }
    return null;
  };
}
