import { UsageError } from "./output.ts";

export type ConfigDoc = Record<string, unknown>;

function decode(token: string): string {
  return token.replaceAll("~1", "/").replaceAll("~0", "~");
}

/** RFC 6901. An empty pointer is the whole document. */
function splitPointer(pointer: string): string[] {
  if (pointer === "") return [];
  if (!pointer.startsWith("/"))
    throw new UsageError(`A JSON Pointer starts with "/", not "${pointer}".`);
  return pointer.slice(1).split("/").map(decode);
}

export function getAt(doc: unknown, pointer: string): unknown {
  let node = doc;
  for (const key of splitPointer(pointer)) {
    if (typeof node !== "object" || node === null) return undefined;
    node = (node as Record<string, unknown>)[key];
  }
  return node;
}

/** Returns a copy with the value at `pointer` replaced, creating objects on the way. */
export function setAt(doc: ConfigDoc, pointer: string, value: unknown): ConfigDoc {
  const keys = splitPointer(pointer);
  if (keys.length === 0) {
    if (typeof value !== "object" || value === null || Array.isArray(value)) {
      throw new UsageError("The whole config must be a JSON object.");
    }
    return value as ConfigDoc;
  }
  const copy: ConfigDoc = structuredClone(doc);
  let node: Record<string, unknown> | unknown[] = copy;
  for (const [index, key] of keys.entries()) {
    const last = index === keys.length - 1;
    if (Array.isArray(node)) {
      const at = key === "-" ? node.length : Number(key);
      if (!Number.isInteger(at) || at < 0 || at > node.length) {
        throw new UsageError(`"${key}" is not an index of the array at that pointer.`);
      }
      if (last) node[at] = value;
      else node = (node[at] ??= {}) as Record<string, unknown>;
    } else {
      if (last) node[key] = value;
      else {
        const next = node[key];
        node = (typeof next === "object" && next !== null ? next : (node[key] = {})) as Record<
          string,
          unknown
        >;
      }
    }
  }
  return copy;
}

export interface Change {
  pointer: string;
  before: unknown;
  after: unknown;
}

function encode(key: string): string {
  return key.replaceAll("~", "~0").replaceAll("/", "~1");
}

/** The smallest set of pointers whose values differ, objects compared key by key. */
export function diff(before: unknown, after: unknown, at = ""): Change[] {
  const isObject = (value: unknown): value is Record<string, unknown> =>
    typeof value === "object" && value !== null && !Array.isArray(value);
  if (isObject(before) && isObject(after)) {
    const keys = [...new Set([...Object.keys(before), ...Object.keys(after)])].sort();
    return keys.flatMap((key) => diff(before[key], after[key], `${at}/${encode(key)}`));
  }
  return JSON.stringify(before) === JSON.stringify(after) ? [] : [{ pointer: at, before, after }];
}
