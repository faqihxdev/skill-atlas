import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import type { Command } from "../args.ts";
import { BlockedError, EXIT, print, printJson, UsageError, type ExitCode } from "../output.ts";
import { findSkillDir, tilde, VERSION } from "../paths.ts";

type InstallCommand = Extract<Command, { name: "install-skill" }>;
type UninstallCommand = Extract<Command, { name: "uninstall-skill" }>;

const SKILL = "skill-atlas-setup";
const MANIFEST = ".skill-atlas-install.json";

/** Each agent's own skills folder, relative to the home folder, and the folder that shows it is installed. */
export const PROVIDER_SKILL_DIRS: Record<string, { skills: string; marker: string }> = {
  agents: { skills: ".agents/skills", marker: ".agents" },
  claude: { skills: ".claude/skills", marker: ".claude" },
  codex: { skills: ".codex/skills", marker: ".codex" },
  antigravity: { skills: ".gemini/antigravity/skills", marker: ".gemini" },
  opencode: { skills: ".config/opencode/skills", marker: ".config/opencode" },
  cursor: { skills: ".cursor/skills", marker: ".cursor" },
};

function bundledSkill(): string {
  const dir = findSkillDir();
  if (dir === null)
    throw new BlockedError(
      "SKILL_MISSING",
      "The bundled skill-atlas-setup skill is missing from this install.",
    );
  return dir;
}

export function runSkillPath(json: boolean): ExitCode {
  const dir = bundledSkill();
  if (json) printJson({ path: dir, skill: path.join(dir, "SKILL.md") });
  else print(dir);
  return EXIT.ok;
}

type DestState =
  | { kind: "absent" }
  | { kind: "dangling" }
  | { kind: "file" }
  | { kind: "ok"; isLink: boolean; realPath: string };

async function inspectDest(dest: string): Promise<DestState> {
  const lstat = await fs.lstat(dest).catch(() => null);
  if (lstat === null) return { kind: "absent" };
  const isLink = lstat.isSymbolicLink();
  if (!isLink && !lstat.isDirectory()) return { kind: "file" };
  const realPath = await fs.realpath(dest).catch(() => null);
  if (realPath === null) return isLink ? { kind: "dangling" } : { kind: "file" };
  const stat = await fs.stat(realPath).catch(() => null);
  if (stat === null || !stat.isDirectory()) return isLink ? { kind: "dangling" } : { kind: "file" };
  return { kind: "ok", isLink, realPath };
}

function sameDir(a: string, b: string): boolean {
  if (process.platform === "win32") return a.toLowerCase() === b.toLowerCase();
  return a === b;
}

async function isLinkedPath(target: string, home: string): Promise<boolean> {
  const real = await fs.realpath(target).catch(() => null);
  if (real === null) return false;
  const resolved = path.resolve(target);
  const realHome = await fs.realpath(home).catch(() => path.resolve(home));
  const resolvedRel = path.relative(path.resolve(home), resolved);
  const realRel = path.relative(realHome, real);
  return !sameDir(resolvedRel, realRel);
}

/** Checks whether `skillsDir` resolves to any other provider's skills folder. */
async function sharedWithAnotherProvider(
  providerId: string,
  skillsDir: string,
  home: string,
): Promise<{ otherId: string; hasRealOwner: boolean } | null> {
  const realSkills = await fs.realpath(skillsDir).catch(() => null);
  if (realSkills === null) return null;
  const matches: { otherId: string; otherIsLinked: boolean }[] = [];
  for (const [otherId, { skills }] of Object.entries(PROVIDER_SKILL_DIRS)) {
    if (otherId === providerId) continue;
    const otherPath = path.join(home, skills);
    const otherReal = await fs.realpath(otherPath).catch(() => null);
    if (otherReal !== null && sameDir(realSkills, otherReal)) {
      matches.push({ otherId, otherIsLinked: await isLinkedPath(otherPath, home) });
    }
  }
  if (matches.length === 0) return null;
  const realOwner = matches.find((match) => !match.otherIsLinked);
  if (realOwner) return { otherId: realOwner.otherId, hasRealOwner: true };
  return { otherId: matches[0]!.otherId, hasRealOwner: false };
}

export async function runSkillStatus(json: boolean, home: string): Promise<ExitCode> {
  const source = bundledSkill();
  const bundled = JSON.stringify(await hashes(source));
  const providers = await Promise.all(
    Object.entries(PROVIDER_SKILL_DIRS).map(async ([id, { skills, marker }]) => {
      const markerExists = await exists(path.join(home, marker));
      const dest = path.join(home, skills, SKILL);
      let status: "connected" | "outdated" | "modified" | "not-connected" = "not-connected";
      try {
        const state = await inspectDest(dest);
        if (state.kind === "file") {
          status = "modified";
        } else if (state.kind === "ok") {
          if (JSON.stringify(await hashes(state.realPath)) === bundled) status = "connected";
          else if (await untouched(state.realPath)) status = "outdated";
          else status = "modified";
        }
      } catch {
        status = "not-connected";
      }
      return { id, detected: markerExists, targetDir: tilde(dest, home), status };
    }),
  );
  if (json) printJson({ providers });
  else {
    for (const item of providers) {
      print(`${item.id.padEnd(12)} ${item.status.padEnd(14)} ${item.targetDir}`);
    }
  }
  return EXIT.ok;
}

export async function runUninstallSkill(
  command: UninstallCommand,
  home: string,
): Promise<ExitCode> {
  let targets: { id: string | null; skills: string }[];
  if (command.target !== undefined) {
    targets = [{ id: null, skills: path.resolve(command.target) }];
  } else if (command.provider === "all") {
    targets = Object.entries(PROVIDER_SKILL_DIRS).map(([id, { skills }]) => ({
      id,
      skills: path.join(home, skills),
    }));
  } else {
    const entry = PROVIDER_SKILL_DIRS[command.provider];
    if (entry === undefined) {
      throw new UsageError(
        `--provider must be all or one of ${Object.keys(PROVIDER_SKILL_DIRS).join(", ")}.`,
      );
    }
    targets = [{ id: command.provider, skills: path.join(home, entry.skills) }];
  }

  const results: { path: string; status: "removed" | "absent" | "kept" }[] = [];
  for (const { id, skills } of targets) {
    const dest = path.join(skills, SKILL);
    const state = await inspectDest(dest);
    if (state.kind === "absent") {
      results.push({ path: dest, status: "absent" });
      continue;
    }
    if (state.kind === "dangling") {
      await fs.rm(dest, { force: true });
      results.push({ path: dest, status: "removed" });
      continue;
    }
    if (state.kind === "file") {
      if (!command.force) {
        results.push({ path: dest, status: "kept" });
        continue;
      }
      await fs.rm(dest, { force: true });
      results.push({ path: dest, status: "removed" });
      continue;
    }
    // Never delete another provider's shared copy when disconnecting a single agent whose skills
    // folder (or its ancestor, e.g. ~/.claude -> ~/.agents) resolves to another provider's folder.
    // When both point to a third shared folder (such as dotfiles), allow `agents` to manage it.
    if (!state.isLink && !command.force && id !== null && command.provider !== "all") {
      const selfLinked = await isLinkedPath(skills, home);
      if (selfLinked) {
        const shared = await sharedWithAnotherProvider(id, skills, home);
        if (shared !== null && !(id === "agents" && !shared.hasRealOwner)) {
          throw new BlockedError(
            "SHARED_SKILLS_DIR",
            `This agent shares its skills folder with ${shared.otherId === "agents" ? "Shared (~/.agents)" : shared.otherId}. Disconnect that folder instead.`,
          );
        }
      }
    }
    if (!command.force && !(await untouched(state.realPath))) {
      results.push({ path: dest, status: "kept" });
      continue;
    }
    // If `dest` is a symlink/junction itself, unlink only the link without deleting the target copy.
    if (state.isLink) {
      await fs.rm(dest, { force: true });
    } else {
      await fs.rm(dest, { recursive: true, force: true });
    }
    results.push({ path: dest, status: "removed" });
  }
  if (command.common.json) printJson({ results });
  else {
    for (const item of results) {
      print(`${item.status.padEnd(8)} ${item.path}`);
    }
  }
  return results.some((item) => item.status === "kept") ? EXIT.blocked : EXIT.ok;
}

async function exists(file: string): Promise<boolean> {
  return fs.access(file).then(
    () => true,
    () => false,
  );
}

async function hashes(dir: string): Promise<Record<string, string>> {
  const files = (await fs.readdir(dir, { recursive: true, withFileTypes: true }))
    .filter((entry) => entry.isFile() && entry.name !== MANIFEST)
    .map((entry) => path.relative(dir, path.join(entry.parentPath, entry.name)));
  const pairs = await Promise.all(
    files.sort().map(async (file) => {
      const digest = createHash("sha256")
        .update(await fs.readFile(path.join(dir, file)))
        .digest("hex");
      return [file.split(path.sep).join("/"), digest] as const;
    }),
  );
  return Object.fromEntries(pairs);
}

/** True when the copy at `dest` still matches what an earlier install wrote, so replacing it loses nothing. */
async function untouched(dest: string): Promise<boolean> {
  try {
    const manifest: unknown = JSON.parse(await fs.readFile(path.join(dest, MANIFEST), "utf8"));
    if (typeof manifest !== "object" || manifest === null || !("files" in manifest)) return false;
    return JSON.stringify(manifest.files) === JSON.stringify(await hashes(dest));
  } catch {
    return false;
  }
}

export async function runInstallSkill(command: InstallCommand, home: string): Promise<ExitCode> {
  const source = bundledSkill();
  let targets: string[];
  if (command.target !== undefined) {
    targets = [path.resolve(command.target)];
  } else if (command.provider === "all") {
    const found = await Promise.all(
      Object.values(PROVIDER_SKILL_DIRS).map(async ({ skills, marker }) =>
        (await exists(path.join(home, marker))) ? path.join(home, skills) : null,
      ),
    );
    targets = found.filter((dir): dir is string => dir !== null);
  } else {
    const entry = PROVIDER_SKILL_DIRS[command.provider];
    if (entry === undefined) {
      throw new UsageError(
        `--provider must be all or one of ${Object.keys(PROVIDER_SKILL_DIRS).join(", ")}.`,
      );
    }
    targets = [path.join(home, entry.skills)];
  }

  const files = await hashes(source);
  const results: { path: string; status: "installed" | "unchanged" | "would-install" | "kept" }[] =
    [];
  for (const skills of targets) {
    const dest = path.join(skills, SKILL);
    const state = await inspectDest(dest);
    if (
      state.kind === "ok" &&
      JSON.stringify(await hashes(state.realPath)) === JSON.stringify(files)
    ) {
      results.push({ path: dest, status: "unchanged" });
      continue;
    }
    if (state.kind === "file" && !command.force) {
      results.push({ path: dest, status: "kept" });
      continue;
    }
    if (state.kind === "ok" && !command.force && !(await untouched(state.realPath))) {
      results.push({ path: dest, status: "kept" });
      continue;
    }
    if (command.dryRun) {
      results.push({ path: dest, status: "would-install" });
      continue;
    }
    if (state.kind === "dangling" || (state.kind === "ok" && state.isLink)) {
      await fs.rm(dest, { force: true });
    } else {
      await fs.rm(dest, { recursive: true, force: true });
    }
    await fs.cp(source, dest, { recursive: true });
    await fs.writeFile(
      path.join(dest, MANIFEST),
      `${JSON.stringify({ version: VERSION, files }, null, 2)}\n`,
    );
    results.push({ path: dest, status: "installed" });
  }

  if (command.common.json) printJson({ skill: SKILL, results });
  else {
    for (const result of results) print(`${result.status.padEnd(13)} ${result.path}`);
    if (results.some((result) => result.status === "kept")) {
      print("A copy that was changed after it was installed was kept. Pass --force to replace it.");
    }
  }
  return results.some((result) => result.status === "kept") ? EXIT.blocked : EXIT.ok;
}
