/** Enough for a long paragraph while leaving most of a message's budget for the question. */
const QUOTE_LIMIT = 600;

const BLOCK_TAG = /^(P|DIV|LI|TR|H[1-6]|BLOCKQUOTE|PRE|BR|DT|DD)$/i;

function inAside(node: Node | null): boolean {
  if (!node) return false;
  const element = node instanceof Element ? node : node.parentElement;
  return Boolean(element?.closest("aside"));
}

function insideHidden(node: Node | null): boolean {
  if (!node) return false;
  const element = node instanceof Element ? node : node.parentElement;
  return Boolean(element?.closest(".sr-only"));
}

function collectVisibleText(node: Node, out: string[]): void {
  if (node.nodeType === Node.TEXT_NODE) {
    out.push(node.textContent ?? "");
    return;
  }
  if (node instanceof Element) {
    if (node.classList.contains("sr-only")) return;
    const block = BLOCK_TAG.test(node.tagName);
    if (block && out.length > 0) out.push(" ");
    for (const child of node.childNodes) collectVisibleText(child, out);
    if (block) out.push(" ");
    return;
  }
  for (const child of node.childNodes) collectVisibleText(child, out);
}

/** Extracts the file's own text from a selection, without hints for screen readers or the labels around code. */
function visibleSelectionText(selection: Selection): string {
  const chunks: string[] = [];
  for (let index = 0; index < selection.rangeCount; index += 1) {
    const range = selection.getRangeAt(index);
    if (insideHidden(range.commonAncestorContainer)) continue;
    const fragment = range.cloneContents();
    for (const added of fragment.querySelectorAll(".sr-only, [data-highlight-ignore]")) {
      added.remove();
    }
    const parts: string[] = [];
    collectVisibleText(fragment, parts);
    const text = parts.join("").trim();
    if (text !== "") chunks.push(text);
  }
  return chunks.join(" ");
}

/** Normalizes and caps a passage as a Markdown blockquote followed by a blank line. */
function formatQuote(raw: string): string | null {
  const text = raw.replace(/\s+/g, " ").trim();
  if (text === "") return null;
  const body = text.length > QUOTE_LIMIT ? `${text.slice(0, QUOTE_LIMIT - 1).trimEnd()}…` : text;
  return `> ${body}\n\n`;
}

/** The passage selected in the side panel, quoted for the composer, or null when there is none. */
export function selectedQuote(): string | null {
  const selection = window.getSelection();
  if (
    !selection ||
    selection.isCollapsed ||
    !inAside(selection.anchorNode) ||
    !inAside(selection.focusNode)
  ) {
    return null;
  }
  return formatQuote(visibleSelectionText(selection));
}
