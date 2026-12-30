import { hasFiles, type AtlasFile, type AtlasNode } from "../../../shared/atlas.ts";
import { ATLAS_SCHEME, atlasHref, parseAtlasHref } from "../../../shared/atlasLinks.ts";
import { findHeadingLine } from "../../../shared/markdownHeadings.ts";
import { toPosix } from "../../shared/files.ts";
import type { ScannedFileText } from "../../shared/model.ts";

const MAX_ANSWER = 12_000;

/** `[label](target "title")`, with the target in angle brackets or holding balanced brackets. */
const INLINE_LINK =
  /\[([^\]\n]+)\]\(\s*(?:<([^<>\n]+)>|((?:[^\s()<>]|\([^\s()<>]*\))+))(?:\s+(?:"[^"\n]*"|'[^'\n]*'))?\s*\)/g;
/** `[id]: target "title"` on a line of its own, which `[label][id]` links use. */
const DEFINITION =
  /^( {0,3}\[[^\]\n]+\]:[ \t]*)(?:<([^<>\n]+)>|(\S+))(?:[ \t]+(?:"[^"\n]*"|'[^'\n]*'|\([^)\n]*\)))?[ \t]*$/gm;
const AUTOLINK = /<([A-Za-z][\w+.-]{1,31}:[^\s<>]*)>/g;
/**
 * What `atlas:` can point at, such as `skill:name/file.md`. Each part starts like a name, so a
 * drive, a root, a home folder, a variable or `..` never passes.
 */
const NODE_TARGET = /^(?:skill|mcp|tool|doc|provider):(?:\.?[\p{L}\p{N}_@-][^:/]*(?:\/|$))+$/iu;

export interface ResolvedTarget {
  node: AtlasNode;
  path: string | null;
  line: number | null;
  section?: string | null;
}

function cleanPath(raw: string): string {
  return toPosix(raw.trim()).replace(/^\.\//, "").replace(/^\/+/, "");
}

interface IndexedNodeFile {
  file: AtlasFile;
  lowerPath: string;
  lowerAbs: string;
}

interface IndexedAtlasFile {
  node: AtlasNode;
  file: AtlasFile;
  lowerRel: string;
  lowerAbs: string;
}

interface NodeLinkIndex {
  len: number;
  byId: Map<string, AtlasNode>;
  filesByNode: Map<string, IndexedNodeFile[]>;
  allFiles: IndexedAtlasFile[];
}

const NODE_LINK_CACHE = new WeakMap<readonly AtlasNode[], NodeLinkIndex>();
const TEXT_MAP_CACHE = new WeakMap<
  readonly ScannedFileText[],
  { len: number; texts: Map<string, string> }
>();

function nodeLinkIndexFor(nodes: readonly AtlasNode[]): NodeLinkIndex {
  const cached = NODE_LINK_CACHE.get(nodes);
  if (cached && cached.len === nodes.length) return cached;
  const byId = new Map<string, AtlasNode>();
  const filesByNode = new Map<string, IndexedNodeFile[]>();
  const allFiles: IndexedAtlasFile[] = [];
  for (const node of nodes) {
    byId.set(node.id, node);
    if (!hasFiles(node)) continue;
    const list: IndexedNodeFile[] = [];
    for (const file of node.files) {
      const lowerPath = file.path.toLowerCase();
      const lowerRel = toPosix(file.path).toLowerCase();
      const lowerAbs = toPosix(file.abs).toLowerCase();
      list.push({ file, lowerPath, lowerAbs });
      allFiles.push({ node, file, lowerRel, lowerAbs });
    }
    filesByNode.set(node.id, list);
  }
  const index: NodeLinkIndex = { len: nodes.length, byId, filesByNode, allFiles };
  NODE_LINK_CACHE.set(nodes, index);
  return index;
}

function textMapFor(files: readonly ScannedFileText[]): Map<string, string> {
  const cached = TEXT_MAP_CACHE.get(files);
  if (cached && cached.len === files.length) return cached.texts;
  const texts = new Map(files.map((file) => [`${file.nodeId}\n${file.path}`, file.text]));
  TEXT_MAP_CACHE.set(files, { len: files.length, texts });
  return texts;
}

/** Matches the file's own path, or any longer path that ends in it, such as `skills/alpha/SKILL.md`. */
function findFile(entries: readonly IndexedNodeFile[] | undefined, raw: string): AtlasFile | null {
  if (!entries || entries.length === 0) return null;
  const wanted = cleanPath(raw);
  if (wanted === "") return null;
  const lower = wanted.toLowerCase();
  const suffix = `/${lower}`;
  return (
    entries.find((entry) => entry.file.path === wanted)?.file ??
    entries.find((entry) => entry.lowerPath === lower)?.file ??
    entries.find((entry) => entry.lowerAbs === lower || entry.lowerAbs.endsWith(suffix))?.file ??
    null
  );
}

/** A path with a folder in it can name its node, when Claude got the node ID wrong. */
function nodeOwning(index: NodeLinkIndex, raw: string): AtlasNode | null {
  const wanted = cleanPath(raw).toLowerCase();
  if (!wanted.includes("/")) return null;
  const suffix = `/${wanted}`;
  let owner: AtlasNode | null = null;
  for (const entry of index.allFiles) {
    if (!entry.lowerAbs.endsWith(suffix)) continue;
    if (owner === null) owner = entry.node;
    else if (owner !== entry.node) return null;
  }
  return owner;
}

function splitPathFragment(href: string): {
  path: string;
  line: number | null;
  section: string | null;
} {
  let rest = href.trim();
  let line: number | null = null;
  let section: string | null = null;
  const hash = rest.indexOf("#");
  if (hash !== -1) {
    const frag = rest.slice(hash + 1).trim();
    rest = rest.slice(0, hash);
    const match = /^L(\d{1,7})(?:-L?\d+)?$/i.exec(frag);
    if (match?.[1]) line = Number(match[1]);
    else if (frag) section = frag;
  }
  const colon = /:(\d{1,7})(?::\d{1,5})?$/.exec(rest);
  if (colon?.[1] && colon.index > 1) {
    line ??= Number(colon[1]);
    rest = rest.slice(0, colon.index);
  }
  return { path: rest, line, section };
}

export class LinkChecker {
  private readonly index: NodeLinkIndex;
  private readonly texts: Map<string, string>;

  constructor(nodes: AtlasNode[], files: readonly ScannedFileText[] = []) {
    this.index = nodeLinkIndexFor(nodes);
    this.texts = textMapFor(files);
  }

  /** Unknown nodes are dropped, unknown files fall back to the node, `#section` resolves to a line. */
  resolve(
    nodeId: string,
    rawPath: string | null,
    rawLine: number | null,
    rawSection: string | null = null,
  ): ResolvedTarget | null {
    const node =
      this.index.byId.get(nodeId.trim()) ?? (rawPath ? nodeOwning(this.index, rawPath) : null);
    if (!node) return null;
    let line = rawLine !== null && Number.isInteger(rawLine) && rawLine > 0 ? rawLine : null;
    let file: AtlasFile | null = null;
    if (hasFiles(node)) {
      if (rawPath) file = findFile(this.index.filesByNode.get(node.id), rawPath);
      else if (line !== null || rawSection) file = node.files[0] ?? null;
    }
    let section = rawSection?.trim() ? rawSection.trim() : null;
    if (file !== null && line === null && section !== null) {
      const text = this.texts.get(`${node.id}\n${file.path}`);
      if (text !== undefined) {
        const headingLine = findHeadingLine(text, section);
        if (headingLine !== null) {
          line = headingLine;
          section = null;
        }
      }
    }
    const inside = file !== null && line !== null && file.lines !== null && line <= file.lines;
    return {
      node,
      path: file?.path ?? null,
      line: inside ? line : null,
      ...(file !== null && !inside && section ? { section } : {}),
    };
  }

  /** Resolves a plain relative/atlas path link (never outside the scanned atlas). */
  private resolvePlainPath(href: string): ResolvedTarget | null {
    if (/^[a-z][a-z0-9+.-]*:/i.test(href)) return null;
    const { path: rawPath, line, section } = splitPathFragment(href);
    const cleaned = cleanPath(rawPath).replace(/^~\/\.agents\//i, "");
    if (!cleaned) return null;
    const lower = cleaned.toLowerCase();
    const suffix = `/${lower}`;
    let hit: IndexedAtlasFile | null = null;
    for (const entry of this.index.allFiles) {
      if (entry.lowerRel === lower || entry.lowerAbs.endsWith(suffix)) {
        if (hit !== null) return null;
        hit = entry;
      }
    }
    if (!hit) return null;
    return this.resolve(hit.node.id, hit.file.path, line, section);
  }

  /**
   * One link target: an `atlas:` link in one form, a web link as it is, or null. A link to a node
   * that is gone stays, so the browser marks it as it did while the answer streamed. Only its
   * checked target and line go through.
   */
  private target(href: string): string | null {
    if (href.toLowerCase().startsWith(ATLAS_SCHEME)) {
      const link = parseAtlasHref(href, (id) => this.index.byId.has(id));
      const target = link
        ? this.resolve(link.nodeId, link.path, link.line, link.section ?? null)
        : null;
      if (target) return atlasHref({ ...target, nodeId: target.node.id });
      const gone = parseAtlasHref(href, () => true);
      return gone && NODE_TARGET.test(gone.nodeId)
        ? atlasHref({ nodeId: gone.nodeId, path: null, line: gone.line })
        : null;
    }
    if (/^https?:\/\/[^\s<>]+$/i.test(href)) return href;
    const plain = this.resolvePlainPath(href);
    return plain ? atlasHref({ ...plain, nodeId: plain.node.id }) : null;
  }

  /**
   * Validates standard Markdown links, reference definitions and autolinks against the scanned
   * atlas, stripping every other local path while leaving `atlas:` and http(s) links intact.
   * Safe rendering of unusual/raw markup is enforced in the browser by ReactMarkdown's URL filter.
   */
  answer(text: string): string {
    const rewritten = text
      .replace(INLINE_LINK, (_match, label: string, angled?: string, bare?: string) => {
        const href = this.target(angled ?? bare ?? "");
        return href ? `[${label}](${href})` : label;
      })
      .replace(DEFINITION, (_match, lead: string, angled?: string, bare?: string) => {
        const href = this.target(angled ?? bare ?? "");
        return href ? `${lead}${href}` : "";
      })
      .replace(AUTOLINK, (_match, href: string) => {
        const checked = this.target(href);
        const words = href.replace(/^atlas:/i, "");
        return checked ? `[${words}](${checked})` : words;
      });
    return rewritten.length > MAX_ANSWER ? `${rewritten.slice(0, MAX_ANSWER - 1)}…` : rewritten;
  }
}
