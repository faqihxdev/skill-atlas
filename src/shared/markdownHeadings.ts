const FRONTMATTER = /^---\r?\n(?:[\s\S]*?\r?\n)?---[ \t]*(?:\r?\n|$)/;
const HEADING = /^ {0,3}(#{1,6})\s+(.+?)\s*#*\s*$/;
const SETEXT = /^ {0,3}(=+|-+)\s*$/;

export interface MarkdownHeading {
  /** 1-based line number in the full file (frontmatter included). */
  line: number;
  level: number;
  /** Plain heading text with inline Markdown markers stripped. */
  text: string;
  /** GitHub-style slug, unique within the document (`-1`, `-2` on duplicates). */
  slug: string;
}

/** Strips common inline Markdown syntax so heading text matches what readers see. */
function plainHeading(raw: string): string {
  return raw
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
    .replace(/`([^`]+)`/g, "$1")
    .replace(/[*_~]+/g, "")
    .replace(/<[^>]+>/g, "")
    .trim();
}

/** GitHub-style anchor slug for a heading string (preserves double hyphens from removed punctuation). */
export function slugifyHeading(raw: string): string {
  return plainHeading(raw)
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s-]/gu, "")
    .trim()
    .replace(/\s/g, "-");
}

function collapsedSlug(raw: string): string {
  return slugifyHeading(raw).replace(/-+/g, "-");
}

function countNewlines(value: string): number {
  let count = 0;
  for (let index = 0; index < value.length; index += 1) {
    if (value.charCodeAt(index) === 10) count += 1;
  }
  return count;
}

/** Lists ATX headings in a Markdown document with their 1-based file line and GFM slug. */
export function listHeadings(markdown: string): MarkdownHeading[] {
  const fm = FRONTMATTER.exec(markdown);
  let body = markdown;
  let lineOffset = 0;
  if (fm) {
    const prefix = fm[0];
    const newlines = countNewlines(prefix);
    lineOffset = prefix.endsWith("\n") ? newlines : newlines + 1;
    body = markdown.slice(prefix.length);
  }
  const lines = body.split(/\r?\n/);
  const seen = new Map<string, number>();
  const out: MarkdownHeading[] = [];
  let fenceChar: string | null = null;
  let fenceLen = 0;

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i] ?? "";
    const fence = /^\s{0,3}(`{3,}|~{3,})/.exec(line);
    if (fence?.[1]) {
      const marker = fence[1];
      if (fenceChar === null) {
        fenceChar = marker[0] ?? null;
        fenceLen = marker.length;
      } else if (
        marker[0] === fenceChar &&
        marker.length >= fenceLen &&
        /^\s{0,3}(?:`{3,}|~{3,})\s*$/.test(line)
      ) {
        fenceChar = null;
        fenceLen = 0;
      }
      continue;
    }
    if (fenceChar !== null) continue;
    const pushHeading = (level: number, rawText: string, lineNumber: number) => {
      const text = plainHeading(rawText);
      if (!text) return;
      const base = slugifyHeading(text);
      const count = seen.get(base) ?? 0;
      seen.set(base, count + 1);
      const slug = count === 0 ? base : `${base}-${count}`;
      out.push({ line: lineNumber, level, text, slug });
    };
    const match = HEADING.exec(line);
    if (match?.[1] && match[2]) {
      pushHeading(match[1].length, match[2], lineOffset + i + 1);
      continue;
    }
    const nextLine = lines[i + 1];
    if (
      nextLine !== undefined &&
      line.trim() !== "" &&
      !/^ {0,3}(?:>|\*|-|\+|\d+[.)]\s)/.test(line) &&
      SETEXT.test(nextLine)
    ) {
      const level = nextLine.trimStart().startsWith("=") ? 1 : 2;
      pushHeading(level, line, lineOffset + i + 1);
      i += 1;
    }
  }
  return out;
}

/**
 * Resolves a `#heading` anchor or heading title to its 1-based line number in `markdown`,
 * matching exact GFM slug first, then case-insensitive text or slugified text.
 */
export function findHeadingLine(markdown: string, section: string): number | null {
  const cleaned = section.replace(/^#/, "").trim();
  if (!cleaned) return null;
  let decoded = cleaned;
  try {
    decoded = decodeURIComponent(cleaned);
  } catch {
    // Keep raw text when not valid percent-encoding.
  }
  const headings = listHeadings(markdown);
  if (headings.length === 0) return null;
  const lower = decoded.toLowerCase();
  const slug = slugifyHeading(decoded);
  const collapsed = collapsedSlug(decoded);
  return (
    headings.find((heading) => heading.slug === lower)?.line ??
    headings.find((heading) => heading.slug === slug)?.line ??
    headings.find((heading) => heading.slug.replace(/-+/g, "-") === collapsed)?.line ??
    headings.find((heading) => heading.text.toLowerCase() === lower)?.line ??
    null
  );
}
