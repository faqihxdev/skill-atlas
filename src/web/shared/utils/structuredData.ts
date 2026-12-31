export type StructuredFormat = "json" | "jsonl" | "yaml" | "toml";

export type StructuredResult =
  | { ok: true; format: StructuredFormat; value: unknown }
  | { ok: false; format: StructuredFormat; reason: "too-large" | "invalid" };

export const MAX_STRUCTURED_CHARS = 512_000;
const MAX_DEPTH = 16;

export function structuredFormatForPath(filePath: string): StructuredFormat | null {
  if (/\.json$/i.test(filePath)) return "json";
  if (/\.(?:jsonl|ndjson)$/i.test(filePath)) return "jsonl";
  if (/\.(?:yaml|yml)$/i.test(filePath)) return "yaml";
  if (/\.toml$/i.test(filePath)) return "toml";
  return null;
}

export function structuredFormatLabel(format: StructuredFormat): string {
  switch (format) {
    case "json":
      return "JSON";
    case "jsonl":
      return "JSON Lines";
    case "yaml":
      return "YAML";
    case "toml":
      return "TOML";
  }
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  if (value instanceof Date) return false;
  const proto: unknown = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

/** Converts parsed values to safe acyclic primitives/arrays/plain objects (handling TOML/YAML Dates). */
function sanitizeValue(value: unknown, ancestors: Set<object>, depth: number): unknown {
  if (value === null || value === undefined) return null;
  if (typeof value === "string" || typeof value === "boolean") return value;
  if (typeof value === "number") return Number.isFinite(value) ? value : String(value);
  if (value instanceof Date) {
    return Number.isNaN(value.getTime()) ? String(value) : value.toISOString();
  }
  if (typeof value !== "object" || depth >= MAX_DEPTH) return String(value);
  const container = value as object;
  if (ancestors.has(container)) return "[Circular]";
  ancestors.add(container);
  try {
    if (Array.isArray(container)) {
      return container.map((item) => sanitizeValue(item, ancestors, depth + 1));
    }
    if (isPlainObject(container)) {
      const out: Record<string, unknown> = {};
      for (const [key, item] of Object.entries(container)) {
        out[key] = sanitizeValue(item, ancestors, depth + 1);
      }
      return out;
    }
    return String(container);
  } finally {
    ancestors.delete(container);
  }
}

/**
 * Parses JSON or JSONL synchronously. Parser error messages are intentionally never forwarded
 * because a config parser can quote a line that holds a token.
 */
export function parseSyncStructured(text: string, format: "json" | "jsonl"): StructuredResult {
  if (text.length > MAX_STRUCTURED_CHARS) return { ok: false, format, reason: "too-large" };
  const body = text.startsWith("\uFEFF") ? text.slice(1) : text;
  if (format === "json") {
    try {
      const parsed: unknown = JSON.parse(body);
      return { ok: true, format, value: sanitizeValue(parsed, new Set(), 0) };
    } catch {
      return { ok: false, format, reason: "invalid" };
    }
  }
  const lines = body
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line !== "");
  try {
    const records = lines.map((line) => {
      const parsed: unknown = JSON.parse(line);
      return sanitizeValue(parsed, new Set(), 0);
    });
    return { ok: true, format, value: records };
  } catch {
    return { ok: false, format, reason: "invalid" };
  }
}

/** Lazy-loads `yaml` or `smol-toml` and parses into a safe plain value without leaking raw errors. */
export async function parseAsyncStructured(
  text: string,
  format: "yaml" | "toml",
): Promise<StructuredResult> {
  if (text.length > MAX_STRUCTURED_CHARS) return { ok: false, format, reason: "too-large" };
  const body = text.startsWith("\uFEFF") ? text.slice(1) : text;
  if (format === "yaml") {
    try {
      const { parseDocument } = await import("yaml");
      const doc = parseDocument(body);
      if (doc.errors.length > 0) return { ok: false, format, reason: "invalid" };
      const parsed: unknown = doc.toJS();
      return { ok: true, format, value: sanitizeValue(parsed, new Set(), 0) };
    } catch {
      return { ok: false, format, reason: "invalid" };
    }
  }
  try {
    const { parse } = await import("smol-toml");
    const parsed: unknown = parse(body);
    return { ok: true, format, value: sanitizeValue(parsed, new Set(), 0) };
  } catch {
    return { ok: false, format, reason: "invalid" };
  }
}
