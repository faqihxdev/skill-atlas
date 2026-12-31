import { hasFiles, type AtlasFile, type AtlasNode } from "../../../shared/atlas.ts";

const MARKDOWN_EXT = /\.(md|mdx|markdown)$/i;
const TABLE_EXT = /\.(csv|tsv|tab)$/i;
const DATA_EXT = /\.(json|jsonl|ndjson|yaml|yml|toml)$/i;
const SVG_EXT = /\.svg$/i;

export type FileRenderFormat = "markdown" | "table" | "data" | "svg";

export function isMarkdownFile(filePath: string): boolean {
  return MARKDOWN_EXT.test(filePath);
}

/** Classifies a file into its rendered reader format, or null when shown directly as code/text. */
export function fileRenderFormat(filePath: string): FileRenderFormat | null {
  if (MARKDOWN_EXT.test(filePath)) return "markdown";
  if (TABLE_EXT.test(filePath)) return "table";
  if (DATA_EXT.test(filePath)) return "data";
  if (SVG_EXT.test(filePath)) return "svg";
  return null;
}

export function hasRenderedView(filePath: string): boolean {
  return fileRenderFormat(filePath) !== null;
}

/**
 * Whether opening a file at a specific 1-based source line can mark and reveal that line inside
 * its rendered view; structured trees and image previews open in highlighted Source on line jumps.
 */
export function supportsRenderedLineJump(filePath: string): boolean {
  const format = fileRenderFormat(filePath);
  return format === "markdown" || format === "table";
}

/** The file a card opens to on a single click: `SKILL.md` for skills, or the first file otherwise. */
export function defaultFile(node: AtlasNode): AtlasFile | null {
  if (!hasFiles(node) || node.files.length === 0) return null;
  if (node.kind === "skill") {
    return node.files.find((file) => file.kind === "skill") ?? node.files[0] ?? null;
  }
  return node.files[0] ?? null;
}

export function splitFilePath(filePath: string): { dir: string; name: string } {
  const slash = filePath.lastIndexOf("/");
  if (slash === -1) return { dir: "", name: filePath };
  return { dir: filePath.slice(0, slash + 1), name: filePath.slice(slash + 1) };
}
