import path from "node:path";
import { isInside, samePath, toPosix } from "../../shared/files.ts";
import type { NormalizedTool } from "./adapters/types.ts";

/** `~`, `%NAME%`, `$NAME`, `${NAME}` and `$env:NAME` all name places the guard cannot see. */
const HOME_OR_ENV = /(?:^|[{,]\s*)~|%[^%\s]+%|\$/;
/** A `..` segment, brace-split dot, or absolute/drive path hidden inside a glob brace list. */
const GLOB_ESCAPE =
  /(?:^|[\\/{,\s])\.\.(?:[\\/},\s]|$)|(?:^|[\\/])\.[^\\/]*\{|\}[^\\/]*\.(?:[\\/]|$)|[{,]\s*\.\s*[,}]|[{,]\s*(?:[\\/]|[a-zA-Z]:)/;

function shortText(text: string, limit: number): string {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length > limit ? `${flat.slice(0, limit - 1)}…` : flat;
}

function relativeInRoot(abs: string, root: string): string | null {
  if (samePath(root, abs)) return ".";
  return isInside(root, abs) ? toPosix(path.relative(root, abs)) : null;
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

interface Place {
  root: string;
  rel: string;
}

/**
 * Decides, for every backend, whether a native file tool call stays inside the folders Skill Atlas
 * maps, and what the status line says about it. A CLI's own sandbox comes first; this stops the
 * chat if that ever fails.
 */
export class ToolPolicy {
  private readonly roots: readonly string[];
  private readonly home: string;

  /** `roots[0]` is the CLI's working folder: relative paths resolve against it. */
  constructor(roots: readonly string[], home?: string) {
    this.roots = roots;
    this.home = home ?? path.dirname(path.resolve(roots[0] ?? "."));
  }

  private locate(raw: string): Place | null {
    const trimmed = raw.trim();
    const base = this.roots[0];
    if (base === undefined || HOME_OR_ENV.test(trimmed)) return null;
    const abs = path.resolve(base, trimmed);
    for (const root of this.roots) {
      const rel = relativeInRoot(abs, root);
      if (rel !== null) return { root, rel };
    }
    return null;
  }

  /** Names a place in the root it is in; the first root needs no name. */
  private shown(place: Place, rel: string): string {
    if (place.root === this.roots[0]) return rel;
    const name = path.basename(place.root);
    return rel === "." ? name : `${name}/${rel}`;
  }

  /** A search pattern can spell out the home folder, which the status line shows as `~`. */
  private withoutHome(text: string): string {
    const home = escapeRegExp(toPosix(path.resolve(this.home)));
    return text.replace(new RegExp(home.replaceAll("/", "[\\\\/]+"), "gi"), "~");
  }

  /** The status line for a native read, list or search, or null when it may reach outside. */
  check(tool: NormalizedTool): string | null {
    if (tool.family === "foreign" || tool.family === "bridge") return null;
    const places: Place[] = [];
    for (const raw of tool.paths.length > 0 ? tool.paths : ["."]) {
      const place = this.locate(raw);
      if (place === null) return null;
      places.push(place);
    }
    const where = places[0];
    if (where === undefined) return null;
    if (tool.family === "read") return `Reading ${shortText(this.shown(where, where.rel), 120)}`;
    const pattern = tool.pattern ?? "";
    if (tool.family === "list") {
      const trimmed = pattern.trim();
      if (GLOB_ESCAPE.test(trimmed) || HOME_OR_ENV.test(trimmed)) return null;
      const glob = relativeInRoot(path.resolve(where.root, where.rel, trimmed), where.root);
      return glob === null ? null : `Listing ${shortText(this.shown(where, glob), 120)}`;
    }
    const shownWhere = this.shown(where, where.rel);
    const within = shownWhere === "." ? "" : ` in ${shortText(shownWhere, 80)}`;
    return `Searching for “${shortText(this.withoutHome(pattern), 60)}”${within}`;
  }
}
