const LINE = /([^\r\n]*)(?:\r\n?|\n|$)/g;
const BLANK_LINE = /^[ \t]*$/;
const LIST_ITEM = /^ {0,3}(?:[-*+]|\d{1,9}[.)])(?:[ \t]|$)/;
const CODE_INDENT = /^(?: {4}| {0,3}\t)/;
/** An opening fence, alone on its line or right after the list markers it sits in. */
const FENCE_OPEN = /^([ \t]*(?:(?:[-*+]|\d{1,9}[.)])[ \t]{1,4})*)(`{3,}(?=[^`]*$)|~{3,})/;
const FENCE_CLOSE = /^ *(`{3,}|~{3,})[ \t]*$/;
const HTML_LINE = /^[ \t>*+\-\d.)]*</;
/** A link or footnote definition, or the first line of a label that may turn into one. */
const DEFINITION = /^[ \t>*+\-\d.)]*\[(?:\\(?:.|$)|[^\]\\])*(?:\]:|$)/;

/**
 * Cuts a reply into consecutive blocks that render the same one by one as they do together, so a
 * finished block need not be parsed again while the next still streams. It cuts only after a blank
 * line that ends everything open above it, and leaves the rest whole wherever that is in doubt.
 */
export function splitMarkdownBlocks(text: string): string[] {
  const blocks: string[] = [];
  let from = 0;
  let above: "nothing" | "text" | "gap" = "nothing";
  /** A list goes on past a blank line. After indented code the parser reads `2.` or `> 2.` as text. */
  let takesItems = false;
  let fence: { indent: number; mark: string } | null = null;
  let certain = true;

  for (const { 1: line = "", index } of text.matchAll(LINE)) {
    if (BLANK_LINE.test(line)) {
      if (above === "text") above = "gap";
      continue;
    }
    const afterGap = above === "gap";
    above = "text";

    if (certain && fence) {
      const indent = line.search(/[^ ]/);
      const closes =
        indent <= fence.indent + 3 && FENCE_CLOSE.exec(line)?.[1]?.startsWith(fence.mark) === true;
      // In a list item, a line left of the fence ends it and a mark well right of it can close it.
      // Outside one, both are code. Nothing on these lines tells the two apart.
      certain = indent >= fence.indent && !(closes && indent > Math.max(3, fence.indent));
      if (certain) {
        if (closes) fence = null;
        continue;
      }
    }

    // A definition changes how `[label]` reads in every block.
    if (DEFINITION.test(line)) return [text];
    if (!certain) continue;

    const isItem = LIST_ITEM.test(line);
    const joins = takesItems && (isItem || line.startsWith(">"));
    if (afterGap && !joins && !/^[ \t\uFEFF]/.test(line)) {
      blocks.push(text.slice(from, index));
      from = index;
      takesItems = false;
    }
    takesItems ||= isItem || CODE_INDENT.test(line);

    const [, lead, mark] = FENCE_OPEN.exec(line) ?? [];
    if (lead !== undefined && mark !== undefined) fence = { indent: lead.length, mark };
    // Some HTML runs on through blank lines, and a tab's width depends on where it stands.
    certain = !HTML_LINE.test(line) && !lead?.includes("\t");
  }

  blocks.push(text.slice(from));
  return blocks;
}

/**
 * Holds back incomplete trailing markdown tokens while a reply streams so raw syntax like
 * `[card](atlas:skill:al` or unclosed `**bo` does not flash between chunks.
 */
export function streamingSafeMarkdown(text: string): string {
  if (!text) return text;
  // Don't trim inside an unclosed fenced code block; code blocks already render literally.
  const fenceCount = (text.match(/```/g) ?? []).length;
  if (fenceCount % 2 === 1) return text;

  // Hold back an unfinished markdown link at the tail: `[label` or `[label](url`
  let safe = text.replace(/\[[^\]\n]*(\]\([^)\n]*)?$/, "");

  const lastNewline = safe.lastIndexOf("\n");
  const head = lastNewline === -1 ? "" : safe.slice(0, lastNewline + 1);
  let tail = lastNewline === -1 ? safe : safe.slice(lastNewline + 1);

  // Hold back an odd trailing inline backtick span on the last line.
  const ticks = (tail.match(/`/g) ?? []).length;
  if (ticks % 2 === 1) {
    const idx = tail.lastIndexOf("`");
    tail = tail.slice(0, idx);
  }

  // Count `**` markers outside complete inline-code spans so `` `**` `` is never mistaken for unclosed bold.
  const boldPositions: number[] = [];
  let inCode = false;
  for (let i = 0; i < tail.length; i += 1) {
    if (tail[i] === "`") {
      inCode = !inCode;
    } else if (!inCode && tail[i] === "*" && tail[i + 1] === "*") {
      boldPositions.push(i);
      i += 1;
    }
  }
  if (boldPositions.length % 2 === 1) {
    const idx = boldPositions.at(-1);
    if (idx !== undefined) tail = tail.slice(0, idx);
  }

  safe = head + tail;
  return safe;
}
