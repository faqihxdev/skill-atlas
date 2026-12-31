import { parseDocument } from "yaml";
import type { FrontmatterFields } from "./markdownLines.ts";

const MAX_FRONTMATTER_DEPTH = 12;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const proto: unknown = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

/** Rejects circular YAML aliases, deep nesting and non-plain tags (Date, Set) so the card never crashes. */
function isSafeFieldValue(value: unknown, ancestors: Set<object>, depth: number): boolean {
  if (value === null || value === undefined) return true;
  const kind = typeof value;
  if (kind === "string" || kind === "number" || kind === "boolean") return true;
  if (kind !== "object" || depth >= MAX_FRONTMATTER_DEPTH) return false;
  const container = value as object;
  if (ancestors.has(container)) return false;
  if (!Array.isArray(container) && !isPlainObject(container)) return false;
  ancestors.add(container);
  const children = Array.isArray(container) ? container : Object.values(container);
  const ok = children.every((child) => isSafeFieldValue(child, ancestors, depth + 1));
  ancestors.delete(container);
  return ok;
}

/**
 * The top-level fields of a frontmatter block from `splitFrontmatter`, in file order, or null when
 * its YAML does not parse to a plain acyclic mapping.
 */
export function frontmatterFields(frontmatter: string): FrontmatterFields | null {
  const inner = frontmatter.split(/\r?\n/).slice(1, -1).join("\n");
  try {
    const doc = parseDocument(inner, { logLevel: "error" });
    if (doc.errors.length > 0) return null;
    const value: unknown = doc.toJS();
    if (value === null || value === undefined) return [];
    if (!isPlainObject(value) || !isSafeFieldValue(value, new Set(), 0)) return null;
    return Object.entries(value);
  } catch {
    return null;
  }
}
