import fs from "node:fs/promises";
import path from "node:path";
import type { AtlasEdge, AtlasNode, EdgeKind, Evidence } from "../../../shared/atlas.ts";
import { exists, foldCase, isInside, pathKey, toPosix } from "../../shared/files.ts";
import type { BrokenRef, BrokenRefKind } from "../../shared/model.ts";
import type { Mention } from "./references.ts";

const MAX_EVIDENCE = 8;

export interface Located {
  nodeId: string;
  /** File inside the node, or null when the path is the node's folder or not a known file. */
  file: string | null;
}

/**
 * Maps absolute paths to the nodes that own them. Lookups run for every mention in every file, so
 * they take a path that is already resolved.
 */
export class PathIndex {
  private readonly files = new Map<string, Located>();
  private readonly folders = new Map<string, string[]>();

  addFile(abs: string, nodeId: string, file: string): void {
    this.files.set(pathKey(abs), { nodeId, file });
  }

  addFolder(abs: string, nodeId: string): void {
    const key = pathKey(abs);
    const owners = this.folders.get(key);
    if (owners) owners.push(nodeId);
    else this.folders.set(key, [nodeId]);
  }

  locate(resolved: string): Located[] {
    const key = foldCase(resolved);
    const file = this.files.get(key);
    if (file) return [file];
    for (let end = key.length; end > 0; end = key.lastIndexOf(path.sep, end - 1)) {
      const owners = this.folders.get(key.slice(0, end));
      if (owners) return owners.map((nodeId) => ({ nodeId, file: null }));
    }
    return [];
  }

  isFolderRoot(resolved: string): boolean {
    return this.folders.has(foldCase(resolved));
  }
}

export interface Source {
  node: AtlasNode;
  /** Folder that relative paths in this node are written against. */
  root: string;
  fileAbs: string;
  fileRel: string;
}

function expandHome(raw: string, home: string): string {
  const rest = raw.replace(/^(?:~|%USERPROFILE%|\$HOME|\$env:USERPROFILE)(?=[\\/])/, home);
  return path.resolve(rest);
}

/** Where a relative path may point: from the node's folder, then from the file that names it. */
function* candidatesFor(source: Source, value: string): Generator<string> {
  yield path.resolve(source.root, value);
  const fileFolder = path.dirname(source.fileAbs);
  if (fileFolder !== source.root) yield path.resolve(fileFolder, value);
}

function looksLikeRelativePath(value: string): boolean {
  if (!/^[\w.@-][\w.@/\\-]*$/.test(value) || value.startsWith("-")) return false;
  if (/[\\/]/.test(value)) return true;
  return /\.[A-Za-z][A-Za-z0-9]{0,7}$/.test(value);
}

/** Where references may point that the scanner treats as this machine's own. */
export interface ResolverRoots {
  home: string;
  /** Folders whose sub-folders are skills, so a missing one is a broken skill reference. */
  skillRoots: readonly string[];
  /** Folders the owner keeps: a missing target in one is certainly meant for this machine. */
  ownedRoots: readonly string[];
}

export class Resolver {
  readonly edges = new Map<string, AtlasEdge>();
  readonly brokenRefs: BrokenRef[] = [];
  private readonly existsCache = new Map<string, Promise<boolean>>();
  private readonly nodesById = new Map<string, AtlasNode>();

  private readonly roots: ResolverRoots;
  private readonly index: PathIndex;
  private readonly skills: ReadonlySet<string>;
  private readonly mcps: ReadonlySet<string>;
  private readonly builtInMcps: ReadonlySet<string>;

  constructor(
    roots: ResolverRoots,
    index: PathIndex,
    nodes: AtlasNode[],
    skills: ReadonlySet<string>,
    mcps: ReadonlySet<string>,
    builtInMcps: ReadonlySet<string>,
  ) {
    this.roots = roots;
    this.index = index;
    this.skills = skills;
    this.mcps = mcps;
    this.builtInMcps = builtInMcps;
    for (const node of nodes) this.nodesById.set(node.id, node);
  }

  private isOwned(abs: string): boolean {
    return this.roots.ownedRoots.some((root) => isInside(root, abs));
  }

  private pathExists(abs: string): Promise<boolean> {
    const key = foldCase(abs);
    let cached = this.existsCache.get(key);
    if (!cached) {
      cached = exists(abs);
      this.existsCache.set(key, cached);
    }
    return cached;
  }

  addEdge(
    source: string,
    target: string,
    kind: EdgeKind,
    options: {
      sourceFile?: string | null;
      targetFile?: string | null;
      explicit: boolean;
      evidence?: Evidence;
    },
  ): void {
    const sourceFile = options.sourceFile ?? null;
    const targetFile = options.targetFile ?? null;
    const id = [source, sourceFile ?? "", kind, target, targetFile ?? ""].join("|");
    const existing = this.edges.get(id);
    if (existing) {
      existing.explicit ||= options.explicit;
      if (options.evidence && existing.evidence.length < MAX_EVIDENCE) {
        existing.evidence.push(options.evidence);
      }
      return;
    }
    this.edges.set(id, {
      id,
      source,
      target,
      kind,
      sourceFile,
      targetFile,
      explicit: options.explicit,
      evidence: options.evidence ? [options.evidence] : [],
    });
  }

  private broken(source: Source, mention: Mention, kind: BrokenRefKind, inAgents: boolean): void {
    this.brokenRefs.push({
      kind,
      nodeId: source.node.id,
      file: source.fileRel,
      line: mention.line,
      raw: mention.value,
      inAgents,
    });
  }

  private kindFor(source: Source, targetId: string): EdgeKind {
    const isListing =
      source.node.kind === "doc" &&
      (source.node.role === "registry" || source.node.role === "sync-list");
    if (isListing) return "lists";
    const target = this.nodesById.get(targetId);
    if (target?.kind === "mcp") return "uses-mcp";
    if (target?.kind === "tool") return "uses-tool";
    return "references";
  }

  private link(source: Source, mention: Mention, target: Located, explicit: boolean): void {
    const evidence = { file: source.fileRel, line: mention.line, text: mention.text };
    if (target.nodeId === source.node.id) {
      if (target.file === null || target.file === source.fileRel) return;
      this.addEdge(source.node.id, source.node.id, "file-ref", {
        sourceFile: source.fileRel,
        targetFile: target.file,
        explicit,
        evidence,
      });
      return;
    }
    this.addEdge(source.node.id, target.nodeId, this.kindFor(source, target.nodeId), {
      sourceFile: source.fileRel,
      targetFile: target.file,
      explicit,
      evidence,
    });
  }

  private resolvePath(
    source: Source,
    mention: Mention,
    abs: string,
    missingKind: "missing-link" | "missing-path",
  ): Promise<void> | undefined {
    const located = this.index.locate(abs);
    for (const target of located) this.link(source, mention, target, true);
    const first = located[0];
    if (first) {
      if (first.file !== null || this.index.isFolderRoot(abs)) return undefined;
      this.linkFolder(source, mention, abs, located);
      const kind = missingKind === "missing-link" ? "missing-link" : "missing-file";
      return this.reportIfMissing(source, mention, abs, kind);
    }
    const skillRoot = this.roots.skillRoots.find((root) => isInside(root, abs));
    if (skillRoot !== undefined) {
      const name = toPosix(path.relative(skillRoot, abs)).split("/")[0] ?? "";
      if (!name.startsWith(".") && !this.skills.has(name)) {
        this.broken(source, mention, "missing-skill", true);
        return undefined;
      }
    }
    return this.reportIfMissing(source, mention, abs, missingKind);
  }

  /** The one step of resolving a mention that has to ask the disk. */
  private async reportIfMissing(
    source: Source,
    mention: Mention,
    abs: string,
    kind: BrokenRefKind,
  ): Promise<void> {
    if (await this.pathExists(abs)) return;
    if (kind === "missing-path" && (await this.continuesWithSpace(abs))) return;
    this.broken(source, mention, kind, this.isOwned(abs));
  }

  /** A pointer to a folder inside a skill is a pointer to every file under that folder. */
  private linkFolder(source: Source, mention: Mention, abs: string, located: Located[]): void {
    for (const target of located) {
      if (target.file !== null) continue;
      const node = this.nodesById.get(target.nodeId);
      if (node?.kind !== "skill") continue;
      const folder = toPosix(path.relative(node.path, abs)).toLowerCase();
      if (folder === "" || folder.startsWith("..")) continue;
      for (const file of node.files) {
        if (file.path.toLowerCase().startsWith(`${folder}/`)) {
          this.link(source, mention, { nodeId: node.id, file: file.path }, true);
        }
      }
    }
  }

  /** Links a hinted path when it names a file of the node. A miss is not a broken reference. */
  private resolveSkillPath(source: Source, mention: Mention): void {
    const value = mention.value;
    for (const candidate of candidatesFor(source, value)) {
      const located = this.index.locate(candidate).filter((target) => target.file !== null);
      if (located.length > 0) {
        for (const target of located) this.link(source, mention, target, true);
        return;
      }
    }
    if (source.node.kind !== "skill" || /[\\/]/.test(value)) return;
    const matches = source.node.files.filter((file) => path.posix.basename(file.path) === value);
    const only = matches.length === 1 ? matches[0] : undefined;
    if (only) this.link(source, mention, { nodeId: source.node.id, file: only.path }, false);
  }

  /**
   * A path written without quotes is cut at its first space, so `...\User Data` is read as
   * `...\User`. When the parent folder holds an entry that starts with the cut name and a
   * space, the path is taken as valid.
   */
  private async continuesWithSpace(abs: string): Promise<boolean> {
    const prefix = `${path.basename(abs).toLowerCase()} `;
    try {
      const names = await fs.readdir(path.dirname(abs));
      return names.some((name) => name.toLowerCase().startsWith(prefix));
    } catch {
      return false;
    }
  }

  private resolveName(source: Source, mention: Mention, name: string): boolean {
    const selfName = source.node.kind === "skill" ? source.node.name : null;
    if (this.skills.has(name) && name !== selfName) {
      this.link(source, mention, { nodeId: `skill:${name}`, file: null }, false);
      return true;
    }
    if (this.mcps.has(name)) {
      this.link(source, mention, { nodeId: `mcp:${name}`, file: null }, false);
      return true;
    }
    return this.skills.has(name);
  }

  private resolveCode(source: Source, mention: Mention): void {
    const value = mention.value;
    if (this.resolveName(source, mention, value)) return;
    if (!looksLikeRelativePath(value)) return;

    for (const candidate of candidatesFor(source, value)) {
      const located = this.index.locate(candidate);
      const usable = located.filter(
        (target) => target.file !== null || this.index.isFolderRoot(candidate),
      );
      if (usable.length > 0) {
        for (const target of usable) this.link(source, mention, target, true);
        return;
      }
    }

    if (source.node.kind !== "skill") return;
    const posix = toPosix(value).replace(/^\.\//, "");
    if (posix.includes("/")) {
      const files = source.node.files;
      const asFolder = posix.endsWith("/") ? posix : `${posix}/`;
      if (files.some((file) => file.path.startsWith(asFolder))) return;
      const firstSegment = `${posix.split("/")[0] ?? ""}/`;
      const folderExists = files.some((file) => file.path.startsWith(firstSegment));
      if (folderExists && !posix.endsWith("/")) this.broken(source, mention, "missing-file", true);
      return;
    }
    const matches = source.node.files.filter((file) => path.posix.basename(file.path) === posix);
    const only = matches.length === 1 ? matches[0] : undefined;
    if (only) this.link(source, mention, { nodeId: source.node.id, file: only.path }, false);
  }

  private resolveMcpTool(source: Source, mention: Mention): void {
    const variants = [
      mention.value,
      mention.value.replaceAll("_", "-"),
      mention.value.replaceAll("-", "_"),
    ];
    // A tool of a built-in server is real, but its server is not on the map.
    if (variants.some((variant) => this.builtInMcps.has(variant))) return;
    const id = variants.find((variant) => this.mcps.has(variant));
    if (id) this.link(source, mention, { nodeId: `mcp:${id}`, file: null }, true);
    else this.broken(source, mention, "unknown-mcp", false);
  }

  /** Returns a promise only when the mention has to be looked up on disk. */
  resolve(source: Source, mention: Mention): Promise<void> | undefined {
    switch (mention.type) {
      case "home-path":
        return this.resolvePath(
          source,
          mention,
          expandHome(mention.value, this.roots.home),
          "missing-path",
        );
      case "link": {
        let target = mention.value.replace(/[#?].*$/, "");
        try {
          target = decodeURIComponent(target);
        } catch {
          // Keep the raw target when it is not valid percent-encoding.
        }
        if (target === "") return undefined;
        const abs = path.resolve(path.dirname(source.fileAbs), target);
        return this.resolvePath(source, { ...mention, value: target }, abs, "missing-link");
      }
      case "code":
        this.resolveCode(source, mention);
        return undefined;
      case "mcp-tool":
        this.resolveMcpTool(source, mention);
        return undefined;
      case "name":
        this.resolveName(source, mention, mention.value);
        return undefined;
      case "skill-path":
        this.resolveSkillPath(source, mention);
        return undefined;
    }
  }
}
