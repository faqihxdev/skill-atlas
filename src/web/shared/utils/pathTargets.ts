import { hasFiles, type AtlasFile } from "../../../shared/atlas.ts";
import type { AtlasLink } from "../../../shared/atlasLinks.ts";
import type { AtlasIndex } from "./atlasIndex.ts";

const URL_SCHEME = /^[a-z][a-z0-9+.-]*:\/\//i;
const SHELL_CHARS = /[\r\n|;&<>$()"`'*?]/;
const KNOWN_EXT =
  /\.(?:md|mdx|ts|tsx|js|jsx|mjs|cjs|json|toml|ya?ml|ps1|sh|bash|zsh|py|rs|css|html|txt|cfg|ini|conf|env|lock)$/i;

interface ParsedPathRef {
  rawPath: string;
  line: number | null;
  section: string | null;
}

function joinPosix(base: string[], relative: string): string {
  const leadingSlash = base[0] === "" || (base.length === 0 && relative.startsWith("/"));
  const parts = base.filter((segment) => segment !== "");
  for (const part of relative.split("/")) {
    if (part === "." || part === "") continue;
    if (part === "..") parts.pop();
    else parts.push(part);
  }
  return `${leadingSlash ? "/" : ""}${parts.join("/")}`;
}

function normalizePosix(value: string): string {
  return value.replaceAll("\\", "/");
}

function withoutTrailingSlash(value: string): string {
  return value.replace(/\/+$/, "");
}

interface FileHit {
  nodeId: string;
  file: AtlasFile;
}

/** Each path a reference can name, lower-cased. Where two nodes hold one path, the first wins. */
interface PathTargetIndex {
  home: string[];
  agentsRoot: string[];
  byAbs: Map<string, FileHit>;
  byFolder: Map<string, string>;
  /** Files by their relative path and by each ending of their full one. Null means several match. */
  bySuffix: Map<string, FileHit | null>;
}

const pathTargetIndexes = new WeakMap<AtlasIndex, PathTargetIndex>();

/** Built on the first lookup after a scan, so a reply full of code spans never walks every file. */
function pathTargetIndex(index: AtlasIndex): PathTargetIndex {
  const known = pathTargetIndexes.get(index);
  if (known) return known;
  const byAbs = new Map<string, FileHit>();
  const byFolder = new Map<string, string>();
  const bySuffix = new Map<string, FileHit | null>();
  for (const node of index.atlas.nodes) {
    if ("path" in node) {
      const folder = withoutTrailingSlash(normalizePosix(node.path)).toLowerCase();
      if (!byFolder.has(folder)) byFolder.set(folder, node.id);
    }
    if (!hasFiles(node)) continue;
    for (const file of node.files) {
      const hit = { nodeId: node.id, file };
      const abs = normalizePosix(file.abs).toLowerCase();
      if (!byAbs.has(abs)) byAbs.set(abs, hit);
      const suffixes = new Set([normalizePosix(file.path).toLowerCase()]);
      for (let at = abs.indexOf("/"); at !== -1; at = abs.indexOf("/", at + 1)) {
        suffixes.add(abs.slice(at + 1));
      }
      for (const suffix of suffixes) bySuffix.set(suffix, bySuffix.has(suffix) ? null : hit);
    }
  }
  const built = {
    home: withoutTrailingSlash(normalizePosix(index.atlas.home)).split("/"),
    agentsRoot: withoutTrailingSlash(normalizePosix(index.atlas.agentsRoot)).split("/"),
    byAbs,
    byFolder,
    bySuffix,
  };
  pathTargetIndexes.set(index, built);
  return built;
}

/**
 * Parses a candidate inline path reference such as `~/.agents/skills/alpha/SKILL.md:12`,
 * `references/guide.md#usage`, or `AGENTS.md#L4`. Returns null for non-path code tokens.
 */
export function parsePathReference(raw: string, strictCodeSpan = true): ParsedPathRef | null {
  const trimmed = raw.trim();
  if (trimmed.length < (strictCodeSpan ? 3 : 1) || trimmed.length > 260) return null;
  if (URL_SCHEME.test(trimmed) || /^atlas:/i.test(trimmed) || trimmed.startsWith("-")) return null;
  if (SHELL_CHARS.test(trimmed)) return null;

  let rest = trimmed;
  let line: number | null = null;
  let section: string | null = null;

  const hash = rest.indexOf("#");
  if (hash !== -1) {
    const fragment = rest.slice(hash + 1).trim();
    rest = rest.slice(0, hash);
    if (fragment) {
      const lineMatch = /^L(\d{1,7})(?:-L?\d+)?$/i.exec(fragment);
      if (lineMatch?.[1]) line = Number(lineMatch[1]);
      else section = fragment;
    }
  }

  // Match trailing `:line` or `:line:col`, avoiding Windows drive colons like `C:/...`.
  const colonMatch = /:(\d{1,7})(?::\d{1,5})?$/.exec(rest);
  if (colonMatch?.[1] && colonMatch.index > 1) {
    line ??= Number(colonMatch[1]);
    rest = rest.slice(0, colonMatch.index);
  }

  const cleaned = rest.trim();
  if (!cleaned) return null;
  const hasSlash = cleaned.includes("/") || cleaned.includes("\\");
  if (strictCodeSpan && !hasSlash && !KNOWN_EXT.test(cleaned)) return null;
  // Reject prose sentences that happen to contain a slash (e.g. "open / close").
  if (/\s[/\\]\s/.test(cleaned)) return null;

  return {
    rawPath: cleaned,
    line: line !== null && line > 0 ? line : null,
    section,
  };
}

function clampLine(file: AtlasFile, line: number | null): number | null {
  if (line === null || file.lines === null) return null;
  return line <= file.lines ? line : null;
}

/**
 * Resolves a Markdown link href (relative path, `~/` path, or absolute path) with optional `#section`
 * or `#L<line>` against the atlas and the current file.
 */
export function resolveFileHref(
  index: AtlasIndex,
  href: string,
  fromFile?: AtlasFile | null,
): AtlasLink | null {
  let decoded = href.trim().replace(/\?[^#]*/, "");
  try {
    decoded = decodeURIComponent(decoded);
  } catch {
    // Keep raw text if not valid percent-encoding.
  }
  return resolvePathTarget(index, decoded, fromFile, false);
}

/**
 * Resolves a file path string (such as an inline code span or path link) to an atlas target.
 * Returns null unless it unambiguously matches a file or node scanned in `index`.
 */
export function resolvePathTarget(
  index: AtlasIndex,
  raw: string,
  fromFile?: AtlasFile | null,
  strictCodeSpan = true,
): AtlasLink | null {
  const parsed = parsePathReference(raw, strictCodeSpan);
  if (!parsed) return null;
  const posix = normalizePosix(parsed.rawPath);
  const trimmed = withoutTrailingSlash(posix);
  if (!trimmed) return null;

  const paths = pathTargetIndex(index);
  const section = parsed.section ? { section: parsed.section } : {};
  const toFile = (hit: FileHit): AtlasLink => ({
    nodeId: hit.nodeId,
    path: hit.file.path,
    line: clampLine(hit.file, parsed.line),
    ...section,
  });
  /** What sits at one full path. A folder written with a trailing slash opens on its readme. */
  const lookUp = (full: string): AtlasLink | null => {
    const wanted = full.toLowerCase();
    const readme = posix.endsWith("/") ? paths.byAbs.get(`${wanted}/readme.md`) : undefined;
    const file = paths.byAbs.get(wanted) ?? readme;
    if (file) return toFile(file);
    const nodeId = paths.byFolder.get(wanted);
    return nodeId === undefined ? null : { nodeId, path: null, line: null, ...section };
  };

  // 1. Home-relative `~/...` or absolute path (`C:/...`, `/...`)
  if (trimmed === "~" || trimmed.startsWith("~/")) {
    return lookUp(joinPosix(paths.home, trimmed.slice(2)));
  }
  if (/^[a-z]:\//i.test(trimmed) || trimmed.startsWith("/")) {
    return lookUp(joinPosix([], trimmed));
  }

  // 2. Relative to the current open file (when inside the reader)
  if (fromFile) {
    const baseDir = normalizePosix(fromFile.abs).split("/").slice(0, -1);
    const beside = lookUp(joinPosix(baseDir, trimmed));
    if (beside) return beside;
  }

  // 3. Relative to `~/.agents` (e.g. `AGENTS.md`, `notes/setup.md`, `skills/alpha/SKILL.md`)
  const relative = trimmed.replace(/^\.\//, "");
  const inAgents = lookUp(joinPosix(paths.agentsRoot, relative));
  if (inAgents) return inAgents;

  // 4. Unique suffix match across scanned files (e.g. `alpha/SKILL.md` or unique `guide.md`)
  const unique = paths.bySuffix.get(relative.toLowerCase());
  return unique ? toFile(unique) : null;
}
