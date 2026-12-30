import { hasFiles, type AtlasFile, type AtlasNode } from "../../../shared/atlas.ts";

const MARKDOWN_EXT = /\.(md|mdx|markdown)$/i;

export function isMarkdownFile(filePath: string): boolean {
  return MARKDOWN_EXT.test(filePath);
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
