import type { BigIntStats } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { parse as parseYaml } from "yaml";
import type { SkillNode } from "../../../shared/atlas.ts";
import {
  estimateTokens,
  exists,
  mapPool,
  pathKey,
  readRawLinkTarget,
  readTree,
  resolveLinkTarget,
  sameStat,
  type FileStatSignature,
  type ReadFile,
} from "../../shared/files.ts";
import { reportUnlessMissing } from "../../shared/log.ts";
import type { PlannedSkillRoot } from "../../shared/model.ts";
import type { ParsedSkillMeta, ScanCache } from "./cache.ts";
import { latestDate } from "./references.ts";

interface Frontmatter {
  data: Record<string, unknown>;
  /** Line number where the body starts. */
  bodyLine: number;
}

function parseFrontmatter(text: string): Frontmatter {
  const match = /^---\r?\n([\s\S]*?)\r?\n---\s*(?:\r?\n|$)/.exec(text);
  if (!match) return { data: {}, bodyLine: 1 };
  let data: Record<string, unknown> = {};
  try {
    const parsed: unknown = parseYaml(match[1] ?? "");
    if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
      data = parsed as Record<string, unknown>;
    }
  } catch {
    data = {};
  }
  return { data, bodyLine: match[0].split("\n").length };
}

function asDisplay(value: unknown): string {
  if (typeof value === "string") return value;
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  return JSON.stringify(value);
}

export interface ScannedSkill {
  node: SkillNode;
  texts: Map<string, string>;
  /** True when the skill's folder entry is a symlink or junction. */
  isLink: boolean;
  /** Identifies the SKILL.md on disk; null when the folder has none. */
  skillFileSig: FileStatSignature | null;
  /** `allow_implicit_invocation` from agents/openai.yaml. */
  codexImplicit: boolean | null;
  /** `pathKey` of the real folder: one node per identity, however many folders lead to it. */
  identity: string;
  /** The real folder, links resolved. */
  realPath: string;
  /** The canonical root that named it. */
  rootId: string;
  rootOrigin: PlannedSkillRoot["origin"];
  /** `metadata.group` from SKILL.md. */
  metadataGroup: string | null;
}

function parseCodexPolicy(text: string | null): boolean | null {
  if (!text) return null;
  try {
    const parsed: unknown = parseYaml(text);
    if (typeof parsed !== "object" || parsed === null) return null;
    const policy = (parsed as Record<string, unknown>)["policy"];
    if (typeof policy !== "object" || policy === null) return null;
    const value = (policy as Record<string, unknown>)["allow_implicit_invocation"];
    return typeof value === "boolean" ? value : null;
  } catch {
    return null;
  }
}

function codexPolicy(files: ReadFile[], cache?: ScanCache): boolean | null {
  const yaml = files.find((entry) => entry.file.path.toLowerCase() === "agents/openai.yaml");
  if (!yaml) return null;
  const cached = cache?.getCodexPolicy(yaml);
  if (cached !== undefined) return cached;
  const parsed = parseCodexPolicy(yaml.text);
  cache?.setCodexPolicy(yaml, parsed);
  return parsed;
}

function metadataGroupOf(metadata: unknown): string | null {
  if (typeof metadata !== "object" || metadata === null || Array.isArray(metadata)) return null;
  const group = (metadata as Record<string, unknown>)["group"];
  return typeof group === "string" && group.trim() !== "" ? group : null;
}

function skillMetaOf(skillFile: ReadFile | undefined, cache?: ScanCache): ParsedSkillMeta {
  const cached = skillFile ? cache?.getSkillMeta(skillFile) : undefined;
  if (cached) return cached;
  const skillText = skillFile?.text ?? "";
  const { data } = parseFrontmatter(skillText);
  const frontmatter: Record<string, string> = {};
  for (const [key, value] of Object.entries(data)) frontmatter[key] = asDisplay(value);
  const meta: ParsedSkillMeta = {
    frontmatter,
    description: typeof data["description"] === "string" ? data["description"] : "",
    userInvoked: data["disable-model-invocation"] === true,
    lastDated: latestDate(skillText),
    metadataGroup: metadataGroupOf(data["metadata"]),
  };
  if (skillFile) cache?.setSkillMeta(skillFile, meta);
  return meta;
}

export async function scanSkill(
  entry: SkillDirEntry,
  id: string,
  root: PlannedSkillRoot,
  cache?: ScanCache,
): Promise<ScannedSkill> {
  const { name, entryPath: dir } = entry;
  const files = await readTree(dir, cache);
  const texts = new Map<string, string>();
  for (const read of files) {
    if (read.text !== null) texts.set(read.file.path, read.text);
  }
  const skillFile = files.find((read) => read.file.kind === "skill");
  const meta = skillMetaOf(skillFile, cache);
  const modifiedAt = files.reduce(
    (latest, read) => (read.file.modifiedAt > latest ? read.file.modifiedAt : latest),
    "",
  );
  const bundled =
    name === "skill-atlas-setup" &&
    (await exists(path.join(entry.realPath ?? dir, ".skill-atlas-install.json")));

  return {
    node: {
      id,
      kind: "skill",
      name,
      path: dir,
      description: meta.description,
      frontmatter: meta.frontmatter,
      userInvoked: meta.userInvoked,
      ...(bundled ? { bundled: true } : {}),
      linkTarget: entry.isLink ? entry.target : null,
      registry: null,
      group: null,
      macSynced: false,
      visibility: {},
      files: files.map((read) => read.file),
      bytes: files.reduce((sum, read) => sum + read.file.bytes, 0),
      skillTokens: skillFile?.file.tokens ?? 0,
      descriptionTokens: estimateTokens(`${name}: ${meta.description}`),
      lastDated: meta.lastDated,
      modifiedAt,
    },
    texts,
    isLink: entry.isLink,
    skillFileSig: skillFile?.sig ?? null,
    codexImplicit: codexPolicy(files, cache),
    identity: entry.identity ?? pathKey(dir),
    realPath: entry.realPath ?? dir,
    rootId: root.id,
    rootOrigin: root.origin,
    metadataGroup: meta.metadataGroup,
  };
}

/** One entry of a skills folder: a real folder, or a link to one. */
export interface SkillDirEntry {
  name: string;
  entryPath: string;
  isLink: boolean;
  /** Real folder a link leads to; null for a real folder or a dangling link. */
  target: string | null;
  /** Where a dangling link points, so the watcher can wait for it. */
  rawTarget: string | null;
  /** `pathKey` of the real folder; null for a dangling link. */
  identity: string | null;
  /** The real folder; null for a dangling link. */
  realPath: string | null;
  /** Null when not checked: hub and config roots take every folder. */
  hasSkillFile: boolean | null;
}

/**
 * The real folder a link leads to, when that can be told from the SKILL.md found through the link.
 * If it is the file the skills scan read, and the file has no second name (a hard link), then both
 * paths lead to one folder. Resolving each link costs far more than this, on Windows junctions.
 */
function sharedFolderBehind(
  viaLink: BigIntStats | null,
  skill: ScannedSkill | undefined,
): string | null {
  if (!viaLink || viaLink.nlink !== 1n) return null;
  if (!skill?.skillFileSig || !sameStat(skill.skillFileSig, viaLink)) return null;
  return skill.identity;
}

export interface ListOptions {
  managed: readonly string[];
  checkSkillFile: boolean;
  /** Skills already scanned, by name, for the SKILL.md shortcut through links. */
  known?: ReadonlyMap<string, ScannedSkill>;
}

/**
 * Lists a skills folder without reading the skills. Dot folders and provider-managed folders are
 * left out. Nothing is kept from the last scan: where a link leads can change through a second
 * link, or in place, and neither moves the times of the folder it is in.
 */
export async function listSkillDir(dir: string, options: ListOptions): Promise<SkillDirEntry[]> {
  let entries;
  try {
    entries = await fs.readdir(dir, { withFileTypes: true });
  } catch (error) {
    reportUnlessMissing("read-folder", error, { folder: dir });
    return [];
  }
  const managed = new Set(options.managed);
  const candidates = entries
    .filter((entry) => !entry.name.startsWith(".") && !managed.has(entry.name))
    .sort((a, b) => a.name.localeCompare(b.name));
  const realDir = (await resolveLinkTarget(dir)) ?? dir;
  const listed = await mapPool(candidates, 12, async (entry): Promise<SkillDirEntry | null> => {
    const entryPath = path.join(dir, entry.name);
    const skillFile = path.join(entryPath, "SKILL.md");
    if (entry.isDirectory()) {
      return {
        name: entry.name,
        entryPath,
        isLink: false,
        target: null,
        rawTarget: null,
        identity: pathKey(path.join(realDir, entry.name)),
        realPath: path.join(realDir, entry.name),
        hasSkillFile: options.checkSkillFile ? await exists(skillFile) : null,
      };
    }
    if (!entry.isSymbolicLink()) return null;
    const known = options.known?.get(entry.name);
    const viaLink = known ? await fs.lstat(skillFile, { bigint: true }).catch(() => null) : null;
    const shortcut = sharedFolderBehind(viaLink, known);
    if (shortcut !== null && known) {
      return {
        name: entry.name,
        entryPath,
        isLink: true,
        target: known.realPath,
        rawTarget: null,
        identity: shortcut,
        realPath: known.realPath,
        hasSkillFile: true,
      };
    }
    try {
      if (!(await fs.stat(entryPath)).isDirectory()) return null;
    } catch {
      return {
        name: entry.name,
        entryPath,
        isLink: true,
        target: null,
        rawTarget: await readRawLinkTarget(entryPath),
        identity: null,
        realPath: null,
        hasSkillFile: false,
      };
    }
    const target = await resolveLinkTarget(entryPath);
    return {
      name: entry.name,
      entryPath,
      isLink: true,
      target,
      rawTarget: null,
      identity: target === null ? null : pathKey(target),
      realPath: target,
      hasSkillFile: options.checkSkillFile ? await exists(skillFile) : null,
    };
  });
  return listed.filter((entry): entry is SkillDirEntry => entry !== null);
}

export interface ScannedSkills {
  skills: ScannedSkill[];
  linkedFolders: string[];
  /** Listing of every canonical root, keyed by `pathKey`. */
  listings: Map<string, SkillDirEntry[]>;
  nameClashes: { nodeId: string; name: string; rootId: string; firstPath: string }[];
}

/**
 * Reads every canonical skills root in order. The first root that holds a real folder names its
 * node `skill:<name>`; a later folder of the same name in another root becomes `skill:@<root>/<name>`.
 */
export async function scanSkillRoots(
  roots: readonly PlannedSkillRoot[],
  cache?: ScanCache,
): Promise<ScannedSkills> {
  const skills: ScannedSkill[] = [];
  const linkedFolders: string[] = [];
  const listings = new Map<string, SkillDirEntry[]>();
  const nameClashes: ScannedSkills["nameClashes"] = [];
  const byIdentity = new Set<string>();
  const byName = new Map<string, ScannedSkill>();
  for (const root of roots) {
    const entries = await listSkillDir(root.path, {
      managed: root.managed,
      checkSkillFile: root.requireSkillFile,
      known: byName,
    });
    listings.set(pathKey(root.path), entries);
    const wanted: { entry: SkillDirEntry; id: string }[] = [];
    const takenHere = new Set<string>();
    for (const entry of entries) {
      if (entry.isLink) {
        const followed = entry.target ?? entry.rawTarget;
        if (followed) linkedFolders.push(followed);
      }
      if (entry.identity === null || byIdentity.has(entry.identity)) continue;
      if (root.requireSkillFile && !entry.hasSkillFile) continue;
      byIdentity.add(entry.identity);
      const clash = byName.has(entry.name) || takenHere.has(entry.name);
      takenHere.add(entry.name);
      wanted.push({
        entry,
        id: clash ? `skill:@${root.id}/${entry.name}` : `skill:${entry.name}`,
      });
    }
    const scanned = await mapPool(wanted, 8, ({ entry, id }) => scanSkill(entry, id, root, cache));
    for (const skill of scanned) {
      skills.push(skill);
      const first = byName.get(skill.node.name);
      if (first) {
        nameClashes.push({
          nodeId: skill.node.id,
          name: skill.node.name,
          rootId: root.id,
          firstPath: first.node.path,
        });
      } else {
        byName.set(skill.node.name, skill);
      }
    }
  }
  return { skills, linkedFolders, listings, nameClashes };
}
