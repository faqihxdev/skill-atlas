type MentionType =
  /** An absolute path under the home folder, such as `~/.agents/skills/x/SKILL.md`. */
  | "home-path"
  /** The target of a Markdown link. */
  | "link"
  /** The content of an inline code span. */
  | "code"
  /** An MCP tool name such as `mcp__server__tool`; the value is the server. */
  | "mcp-tool"
  /** A known skill or MCP name outside a code span. */
  | "name"
  /**
   * A path that may name a file of the same skill: the tail of `<skill folder>/scripts/x.mjs`,
   * a quoted file name in a script, or a Python import. It links when the file exists and is
   * never reported as broken.
   */
  | "skill-path";

export interface Mention {
  type: MentionType;
  value: string;
  line: number;
  /** The line it was found on, trimmed for display. */
  text: string;
}

const PLACEHOLDER = /[<>{}*…]|\.\.\.|\$\(/;
const HOME_PATH =
  /(?:~|%USERPROFILE%|\$HOME|\$env:USERPROFILE|[A-Za-z]:[\\/]Users[\\/][^\\/\s`"']+)[\\/][^\s`"'()[\]|,;]+/g;
const MD_LINK = /\[[^\]\n]*\]\(\s*<?([^)\s>]+(?: [^)>]+)?)>?\s*\)/g;
const CODE_SPAN = /`([^`\n]+)`/g;
const MCP_TOOL = /\bmcp__([A-Za-z0-9_-]+?)__[A-Za-z0-9_-]+/g;
const AFTER_PLACEHOLDER =
  /<[^<>\n]{1,60}>[\\/]((?:[\w.@-]+[\\/])*[\w.@-]+\.[A-Za-z][A-Za-z0-9]{0,7})/g;
const QUOTED_FILE = /["']((?:\.{1,2}[\\/])*[\w@-][\w.@\\/-]*\.[A-Za-z][A-Za-z0-9]{0,7})["']/g;
const PYTHON_IMPORT = /^\s*(?:from\s+\.?([A-Za-z_]\w*)\s+import\b|import\s+([A-Za-z_]\w*))/;

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Names are matched outside code spans only when they contain a hyphen or underscore,
 * so ordinary words such as "research" or "notify" are not read as references.
 */
function bareNamePattern(names: Iterable<string>): RegExp | null {
  const distinctive = [...names].filter((name) => /[-_]/.test(name));
  if (distinctive.length === 0) return null;
  distinctive.sort((a, b) => b.length - a.length);
  const alternation = distinctive.map(escapeRegExp).join("|");
  return new RegExp(`(?<![\\w\\\\/.-])(?:${alternation})(?![\\w-]|\\.\\w|[\\\\/])`, "g");
}

function slashNamePattern(names: Iterable<string>): RegExp | null {
  const list = [...names].sort((a, b) => b.length - a.length);
  if (list.length === 0) return null;
  return new RegExp(`(?<=^|[\\s(])/(${list.map(escapeRegExp).join("|")})(?![\\w/-])`, "g");
}

function trimPath(raw: string): string {
  return raw.replace(/[.:]+$/, "");
}

function display(line: string): string {
  const trimmed = line.trim();
  return trimmed.length > 220 ? `${trimmed.slice(0, 217)}...` : trimmed;
}

function isFence(line: string): boolean {
  return /^\s*(```|~~~)/.test(line);
}

export interface KnownNames {
  skills: ReadonlySet<string>;
  mcps: ReadonlySet<string>;
}

interface CompiledPatterns {
  bare: RegExp | null;
  slash: RegExp | null;
}

const PATTERN_CACHE = new WeakMap<KnownNames, CompiledPatterns>();

function patternsFor(known: KnownNames): CompiledPatterns {
  let cached = PATTERN_CACHE.get(known);
  if (!cached) {
    const names = new Set([...known.skills, ...known.mcps]);
    cached = {
      bare: bareNamePattern(names),
      slash: slashNamePattern(known.skills),
    };
    PATTERN_CACHE.set(known, cached);
  }
  return cached;
}

export function extractMentions(text: string, known: KnownNames, markdown: boolean): Mention[] {
  const mentions: Mention[] = [];
  const { bare, slash } = patternsFor(known);
  const lines = text.split("\n");
  let inFence = false;

  for (const [index, rawLine] of lines.entries()) {
    const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
    if (line.length === 0) continue;
    const lineNumber = index + 1;

    if (markdown && isFence(line)) {
      inFence = !inFence;
      continue;
    }

    let shown: string | null = null;
    const push = (type: MentionType, value: string) => {
      shown ??= display(line);
      mentions.push({ type, value, line: lineNumber, text: shown });
    };

    const covered: [number, number][] = [];
    const isCovered = (start: number, end: number) =>
      covered.some(([from, to]) => start < to && end > from);

    const hasSlash = line.includes("/");
    const hasBackslash = line.includes("\\");

    if (hasSlash || hasBackslash) {
      for (const match of line.matchAll(HOME_PATH)) {
        const value = trimPath(match[0]);
        covered.push([match.index, match.index + match[0].length]);
        const isPathList = value.replace(/^\$env:USERPROFILE/, "").indexOf(":", 2) !== -1;
        if (!PLACEHOLDER.test(value) && !isPathList) push("home-path", value);
      }
    }

    if (line.includes("mcp__")) {
      for (const match of line.matchAll(MCP_TOOL)) {
        covered.push([match.index, match.index + match[0].length]);
        if (match[1]) push("mcp-tool", match[1]);
      }
    }

    if (line.includes("<") && (hasSlash || hasBackslash)) {
      for (const match of line.matchAll(AFTER_PLACEHOLDER)) {
        if (match[1] && !isCovered(match.index, match.index + match[0].length)) {
          push("skill-path", match[1]);
        }
      }
    }

    if (!markdown) {
      if (line.includes('"') || line.includes("'")) {
        for (const match of line.matchAll(QUOTED_FILE)) {
          if (match[1]) push("skill-path", match[1]);
        }
      }
      if (line.includes("import")) {
        const imported = PYTHON_IMPORT.exec(line);
        const moduleName = imported?.[1] ?? imported?.[2];
        if (moduleName) push("skill-path", `${moduleName}.py`);
      }
    }

    if (markdown && !inFence) {
      const hasTick = line.includes("`");
      if (line.includes("](")) {
        const spans = hasTick
          ? [...line.matchAll(CODE_SPAN)].map(
              (span) => [span.index, span.index + span[0].length] as const,
            )
          : [];
        for (const match of line.matchAll(MD_LINK)) {
          const target = match[1]?.trim() ?? "";
          const linkStart = match.index;
          const linkEnd = linkStart + match[0].length;
          // A link written inside a code span is an example, not a link.
          if (spans.some(([from, to]) => linkStart >= from && linkEnd <= to)) continue;
          covered.push([match.index, match.index + match[0].length]);
          if (target === "" || /^(?:[a-z][a-z0-9+.-]*:|#|\/\/)/i.test(target)) continue;
          if (/^(?:~|[A-Za-z]:[\\/]|%USERPROFILE%)/.test(target)) continue;
          if (!PLACEHOLDER.test(target)) push("link", target);
        }
      }
      if (hasTick) {
        for (const match of line.matchAll(CODE_SPAN)) {
          const start = match.index;
          const end = start + match[0].length;
          if (isCovered(start + 1, end - 1)) continue;
          covered.push([start, end]);
          const value = match[1]?.trim() ?? "";
          if (value !== "" && !PLACEHOLDER.test(value)) push("code", value);
        }
      }
    }

    if (slash && hasSlash) {
      for (const match of line.matchAll(slash)) {
        const start = match.index;
        const end = start + match[0].length;
        if (isCovered(start, end) || !match[1]) continue;
        covered.push([start, end]);
        push("name", match[1]);
      }
    }

    if (bare && (line.includes("-") || line.includes("_"))) {
      for (const match of line.matchAll(bare)) {
        const start = match.index;
        const end = start + match[0].length;
        if (isCovered(start, end)) continue;
        push("name", match[0]);
      }
    }
  }
  return mentions;
}

/** The newest `YYYY-MM-DD` stamp in the text. */
export function latestDate(text: string): string | null {
  let latest: string | null = null;
  for (const match of text.matchAll(/\b(20\d{2})-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])\b/g)) {
    if (latest === null || match[0] > latest) latest = match[0];
  }
  return latest;
}
