import fs from "node:fs/promises";
import path from "node:path";
import type { AtlasFile, FileKind } from "../../shared/atlas.ts";
import { reportUnlessMissing } from "./log.ts";

/** Largest file whose text is read for references and line counts. */
export const MAX_TEXT_BYTES = 1024 * 1024;
const MAX_FILES_PER_NODE = 600;
const FOLDERS_AT_ONCE = 8;
const SKIPPED_FOLDERS = new Set(["node_modules", ".git", "__pycache__", ".venv", "dist"]);

export function toPosix(p: string): string {
  return p.replaceAll("\\", "/");
}

/**
 * The form of a path that two names for one file share. Windows and macOS (by default) ignore
 * case in names; Linux does not, so folding case there would merge two different folders.
 */
export function pathKey(p: string, platform: NodeJS.Platform = process.platform): string {
  return foldCase(path.resolve(p), platform);
}

/** `pathKey` for a path that is already absolute and normalized, on hot lookup paths. */
export function foldCase(resolved: string, platform: NodeJS.Platform = process.platform): string {
  return platform === "win32" || platform === "darwin" ? resolved.toLowerCase() : resolved;
}

/** Replaces a leading home-folder prefix with `~` in forward-slash form, matching every other finding. */
export function tildePath(abs: string, home: string): string {
  const normal = toPosix(abs);
  const base = toPosix(home).replace(/\/+$/, "");
  const lower = foldCase(normal);
  const baseLower = foldCase(base);
  if (lower === baseLower) return "~";
  if (lower.startsWith(`${baseLower}/`)) return `~${normal.slice(base.length)}`;
  return normal;
}

export function samePath(a: string, b: string): boolean {
  return pathKey(a) === pathKey(b);
}

export function isInside(parent: string, child: string): boolean {
  const rel = path.relative(pathKey(parent), pathKey(child));
  return rel !== "" && !rel.startsWith("..") && !path.isAbsolute(rel);
}

/** Expands a leading `~` to the home folder; anything else is resolved as given. */
export function expandTilde(p: string, home: string): string {
  if (p === "~") return path.resolve(home);
  if (/^~[\\/]/.test(p)) return path.resolve(home, p.slice(2));
  return path.resolve(p);
}

/**
 * A filesystem or drive root, or the home folder itself. Reading one of these as a skills folder
 * or a project would walk the whole disk or every dotfile.
 */
function isTooBroad(p: string, home: string): boolean {
  const resolved = path.resolve(p);
  return path.parse(resolved).root === resolved || samePath(resolved, home);
}

export async function exists(p: string): Promise<boolean> {
  try {
    await fs.access(p);
    return true;
  } catch {
    return false;
  }
}

/** Resolves a path known to be a symlink or junction, or returns null when dangling. */
export async function resolveLinkTarget(p: string): Promise<string | null> {
  try {
    return await fs.realpath(p);
  } catch {
    return null;
  }
}

/** Resolved target of a known symlink or junction even while its target folder is temporarily missing. */
export async function readRawLinkTarget(p: string): Promise<string | null> {
  try {
    const raw = (await fs.readlink(p)).replace(/^(?:\\\\\?\\|\\\?\?\\)/, "");
    return path.resolve(path.dirname(p), raw);
  } catch {
    return null;
  }
}

/**
 * Where a path really leads, with every link on the way followed. The part that does not exist yet
 * is kept as written, below the nearest folder that does.
 */
async function canonicalPath(p: string): Promise<string> {
  let at = path.resolve(p);
  const missing: string[] = [];
  for (let links = 0; links < 40;) {
    const real = await resolveLinkTarget(at);
    if (real !== null) return path.join(real, ...missing);
    const raw = await readRawLinkTarget(at);
    if (raw !== null) {
      links += 1;
      at = raw;
      continue;
    }
    const parent = path.dirname(at);
    if (parent === at) break;
    missing.unshift(path.basename(at));
    at = parent;
  }
  return path.join(at, ...missing);
}

/** A path as written and, when links make it differ, as it really is. A check must pass for both. */
export async function pathForms(p: string): Promise<string[]> {
  const written = path.resolve(p);
  const real = await canonicalPath(written);
  return samePath(written, real) ? [written] : [written, real];
}

/** `isTooBroad` for a folder that may be reached through a link, as the home folder may be. */
export async function leadsTooBroad(p: string, home: string): Promise<boolean> {
  const [forms, homes] = await Promise.all([pathForms(p), pathForms(home)]);
  return forms.some((form) => homes.some((at) => isTooBroad(form, at)));
}

/** How two folders overlap once links are followed: the same one, or one inside the other. */
export async function folderOverlap(
  a: string,
  b: string,
): Promise<"same" | "inside" | "contains" | null> {
  const [as, bs] = await Promise.all([pathForms(a), pathForms(b)]);
  const any = (test: (x: string, y: string) => boolean) =>
    as.some((x) => bs.some((y) => test(x, y)));
  if (any(samePath)) return "same";
  if (any((x, y) => isInside(y, x))) return "inside";
  return any(isInside) ? "contains" : null;
}

/** The folder a link points at, or null when the path is not a link or the link is dangling. */
export async function linkTarget(p: string): Promise<{ isLink: boolean; target: string | null }> {
  try {
    const stat = await fs.lstat(p);
    if (!stat.isSymbolicLink()) return { isLink: false, target: null };
  } catch {
    return { isLink: false, target: null };
  }
  return { isLink: true, target: await resolveLinkTarget(p) };
}

export function estimateTokens(text: string): number {
  return Math.ceil(text.length / 4);
}

function countLines(text: string): number {
  if (text === "") return 0;
  let count = 0;
  let pos = text.indexOf("\n");
  while (pos !== -1) {
    count += 1;
    pos = text.indexOf("\n", pos + 1);
  }
  return text.endsWith("\n") ? count : count + 1;
}

function isDirectoryError(error: unknown): boolean {
  return error instanceof Error && "code" in error && error.code === "EISDIR";
}

function looksBinary(buffer: Buffer): boolean {
  return buffer.subarray(0, 8192).includes(0);
}

function kindOf(relPath: string): FileKind {
  const lower = relPath.toLowerCase();
  if (lower === "skill.md") return "skill";
  const first = lower.split("/")[0] ?? "";
  if (first === "references" || first === "reference") return "reference";
  if (first === "scripts") return "script";
  if (first === "agents") return "agent";
  if (first === "data" || first === "assets") return "data";
  return "other";
}

export interface FileStatSignature {
  mtimeNs: bigint;
  ctimeNs: bigint;
  size: bigint;
  ino: bigint;
  dev: bigint;
}

export interface ReadFile {
  file: AtlasFile;
  /** Null for binary files and files over the size limit. */
  text: string | null;
  sig: FileStatSignature;
}

export interface CachedReadFile {
  value: ReadFile;
  safeToTrust: boolean;
}

interface FolderEntry {
  name: string;
  isFolder: boolean;
}

export interface CachedFolder {
  sig: FileStatSignature;
  entries: readonly FolderEntry[];
  safeToTrust: boolean;
}

export interface FileReadCache {
  getFile(abs: string, relPath: string): CachedReadFile | undefined;
  setFile(value: ReadFile, readStartedAt: number): void;
  deleteFile(abs: string): void;
  getFolder(dir: string): CachedFolder | undefined;
  setFolder(
    dir: string,
    sig: FileStatSignature,
    entries: readonly FolderEntry[],
    readStartedAt: number,
  ): void;
}

/** Copies the fields out, so that a cached signature does not keep the whole stat object alive. */
export function signatureOf(stat: FileStatSignature): FileStatSignature {
  const { mtimeNs, ctimeNs, size, ino, dev } = stat;
  return { mtimeNs, ctimeNs, size, ino, dev };
}

export function sameStat(a: FileStatSignature, b: FileStatSignature): boolean {
  return (
    a.mtimeNs === b.mtimeNs &&
    a.ctimeNs === b.ctimeNs &&
    a.size === b.size &&
    a.ino === b.ino &&
    a.dev === b.dev
  );
}

async function readOne(
  abs: string,
  relPath: string,
  cache?: FileReadCache,
): Promise<ReadFile | null> {
  if (cache) {
    const cached = cache.getFile(abs, relPath);
    if (cached?.safeToTrust) {
      let stat;
      try {
        stat = await fs.stat(abs, { bigint: true });
      } catch (error) {
        reportUnlessMissing("read-file", error, { file: abs });
        cache.deleteFile(abs);
        return null;
      }
      if (!stat.isFile()) {
        cache.deleteFile(abs);
        return null;
      }
      if (sameStat(cached.value.sig, stat)) return cached.value;
    }
  }

  const readStartedAt = cache ? Date.now() : 0;
  let handle: fs.FileHandle;
  try {
    handle = await fs.open(abs, "r");
  } catch (error) {
    if (isDirectoryError(error)) {
      cache?.deleteFile(abs);
      return null;
    }
    reportUnlessMissing("read-file", error, { file: abs });
    cache?.deleteFile(abs);
    return null;
  }

  try {
    const stat = await handle.stat({ bigint: true });
    if (!stat.isFile()) {
      cache?.deleteFile(abs);
      return null;
    }
    const bytes = Number(stat.size);
    const modifiedAt = stat.mtime.toISOString();
    const base = { path: relPath, abs, kind: kindOf(relPath), bytes, modifiedAt };
    const sig = signatureOf(stat);
    let result: ReadFile;
    if (bytes > MAX_TEXT_BYTES) {
      result = { file: { ...base, lines: null, tokens: null }, text: null, sig };
    } else {
      const buffer = await handle.readFile();
      if (looksBinary(buffer)) {
        result = { file: { ...base, lines: null, tokens: null }, text: null, sig };
      } else {
        const text = buffer.toString("utf8");
        const counts = { lines: countLines(text), tokens: estimateTokens(text) };
        result = { file: { ...base, ...counts }, text, sig };
      }
    }
    cache?.setFile(result, readStartedAt);
    return result;
  } catch (error) {
    reportUnlessMissing("read-file", error, { file: abs });
    cache?.deleteFile(abs);
    return null;
  } finally {
    await handle.close();
  }
}

/** Runs async work over items with bounded concurrency, preserving input order. */
export async function mapPool<T, R>(
  items: readonly T[],
  limit: number,
  fn: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  if (items.length === 0) return [];
  const results = new Array<R>(items.length);
  const workers = Math.min(limit, items.length);
  let next = 0;
  await Promise.all(
    Array.from({ length: workers }, async () => {
      while (next < items.length) {
        const index = next;
        next += 1;
        results[index] = await fn(items[index] as T, index);
      }
    }),
  );
  return results;
}

interface Found {
  abs: string;
  relPath: string;
  isFolder: boolean;
}

/**
 * The files and folders directly inside a folder, in name order. Adding, removing or renaming an
 * entry moves the folder's own times, so with a cache it is listed again only when they have moved.
 */
async function listFolder(folder: Found, cache?: FileReadCache): Promise<readonly FolderEntry[]> {
  const { abs, relPath } = folder;
  const readStartedAt = cache ? Date.now() : 0;
  // Only the node's own folder is followed when it is a link.
  const statFolder = relPath === "" ? fs.stat : fs.lstat;
  const stat = cache ? await statFolder(abs, { bigint: true }).catch(() => null) : null;
  if (cache && stat) {
    // A folder can be turned into a link, or a link into a folder, without moving the parent's
    // times. The first shows here; the second is why a folder that holds a link is not cached.
    if (stat.isSymbolicLink()) return [];
    const cached = cache.getFolder(abs);
    if (cached?.safeToTrust && sameStat(cached.sig, stat)) return cached.entries;
  }
  let listed;
  try {
    listed = await fs.readdir(abs, { withFileTypes: true });
  } catch (error) {
    reportUnlessMissing("read-folder", error, { folder: abs });
    return [];
  }
  const entries = listed
    .filter((entry) => (entry.isDirectory() ? !SKIPPED_FOLDERS.has(entry.name) : entry.isFile()))
    .sort((a, b) => a.name.localeCompare(b.name))
    .map((entry) => ({ name: entry.name, isFolder: entry.isDirectory() }));
  if (cache && stat && !listed.some((entry) => entry.isSymbolicLink())) {
    cache.setFolder(abs, stat, entries, readStartedAt);
  }
  return entries;
}

/**
 * The first files under a folder, as a depth-first walk in name order meets them. Folders are
 * listed a few at a time and each is replaced in place by its entries, which keeps that order.
 */
async function findFiles(root: string, cache?: FileReadCache): Promise<Found[]> {
  let found: Found[] = [{ abs: root, relPath: "", isFolder: true }];
  for (;;) {
    const folders = found.filter((entry) => entry.isFolder).slice(0, FOLDERS_AT_ONCE);
    if (folders.length === 0) return found;
    const listed = await Promise.all(folders.map((folder) => listFolder(folder, cache)));
    const inside = new Map(folders.map((folder, index) => [folder, listed[index] ?? []]));
    const next: Found[] = [];
    let files = 0;
    const add = (entry: Found) => {
      if (files === MAX_FILES_PER_NODE) return;
      if (!entry.isFolder) files += 1;
      next.push(entry);
    };
    for (const entry of found) {
      const entries = inside.get(entry);
      if (!entries) {
        add(entry);
        continue;
      }
      const prefix = entry.relPath === "" ? "" : `${entry.relPath}/`;
      for (const { name, isFolder } of entries) {
        add({ abs: `${entry.abs}${path.sep}${name}`, relPath: `${prefix}${name}`, isFolder });
      }
    }
    found = next;
  }
}

/** Reads every file under a folder, following the folder itself if it is a link. */
export async function readTree(root: string, cache?: FileReadCache): Promise<ReadFile[]> {
  const found = await findFiles(root, cache);
  const read = await mapPool(found, 12, ({ abs, relPath }) => readOne(abs, relPath, cache));
  const out = read.filter((entry): entry is ReadFile => entry !== null);
  out.sort(
    (a, b) => fileOrder(a.file) - fileOrder(b.file) || a.file.path.localeCompare(b.file.path),
  );
  return out;
}

export async function readSingle(abs: string, cache?: FileReadCache): Promise<ReadFile | null> {
  return readOne(abs, path.basename(abs), cache);
}

/** Uncapped UTF-8 read for semantic root files (registry, sync list, CLAUDE.md) over MAX_TEXT_BYTES. */
export async function readTextIfExists(abs: string): Promise<string | null> {
  try {
    return await fs.readFile(abs, "utf8");
  } catch (error) {
    reportUnlessMissing("read-file", error, { file: abs });
    return null;
  }
}

const KIND_ORDER: Record<FileKind, number> = {
  skill: 0,
  agent: 1,
  reference: 2,
  script: 3,
  data: 4,
  other: 5,
};

function fileOrder(file: AtlasFile): number {
  return KIND_ORDER[file.kind];
}

export async function folderSize(root: string): Promise<{ bytes: number; fileCount: number }> {
  const files: string[] = [];
  async function walk(dir: string, depth: number): Promise<void> {
    if (depth > 6 || files.length > 5000) return;
    let entries;
    try {
      entries = await fs.readdir(dir, { withFileTypes: true });
    } catch (error) {
      reportUnlessMissing("read-folder", error, { folder: dir });
      return;
    }
    for (const entry of entries) {
      const abs = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (!SKIPPED_FOLDERS.has(entry.name)) await walk(abs, depth + 1);
      } else if (entry.isFile()) {
        files.push(abs);
      }
    }
  }
  await walk(root, 0);
  const sizes = await mapPool(files, 12, async (abs) => {
    try {
      return (await fs.stat(abs)).size;
    } catch (error) {
      reportUnlessMissing("read-file", error, { file: abs });
      return null;
    }
  });
  let bytes = 0;
  let fileCount = 0;
  for (const size of sizes) {
    if (size === null) continue;
    bytes += size;
    fileCount += 1;
  }
  return { bytes, fileCount };
}
