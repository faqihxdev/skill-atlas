import { useQuery } from "@tanstack/react-query";
import { reportError } from "../api/report.ts";
import {
  MAX_STRUCTURED_CHARS,
  parseAsyncStructured,
  parseSyncStructured,
  type StructuredFormat,
  type StructuredResult,
} from "../utils/structuredData.ts";

type AsyncParser = (text: string) => Promise<StructuredResult>;

async function loadParser(format: "yaml" | "toml"): Promise<AsyncParser> {
  try {
    if (format === "yaml") {
      await import("yaml");
      return (text) => parseAsyncStructured(text, "yaml");
    }
    await import("smol-toml");
    return (text) => parseAsyncStructured(text, "toml");
  } catch (error) {
    reportError("load-structured-parser", error);
    return () => Promise.resolve({ ok: false, format, reason: "invalid" });
  }
}

/**
 * Parses JSON/JSONL synchronously and YAML/TOML lazily through TanStack Query so the optional
 * YAML/TOML parser modules only download when the user opens one of those files.
 */
export function useStructuredData(
  text: string,
  format: StructuredFormat,
): StructuredResult | "loading" {
  const isAsync = format === "yaml" || format === "toml";
  const tooLarge = text.length > MAX_STRUCTURED_CHARS;

  const parserQuery = useQuery({
    queryKey: ["structured-parser", format],
    queryFn: () => (isAsync ? loadParser(format) : Promise.resolve(null)),
    enabled: isAsync && !tooLarge,
    staleTime: "static",
    retry: false,
    networkMode: "always",
  });

  const valueQuery = useQuery({
    queryKey: ["structured-value", format, text],
    queryFn: () =>
      isAsync
        ? parseAsyncStructured(text, format)
        : Promise.resolve(parseSyncStructured(text, format)),
    enabled: isAsync && !tooLarge && parserQuery.data !== undefined,
    staleTime: "static",
    retry: false,
    networkMode: "always",
  });

  if (tooLarge) return { ok: false, format, reason: "too-large" };
  if (!isAsync) return parseSyncStructured(text, format);
  if (parserQuery.isPending || valueQuery.isPending) return "loading";
  return valueQuery.data ?? { ok: false, format, reason: "invalid" };
}
