import { useQuery } from "@tanstack/react-query";
import { reportError } from "../api/report.ts";
import { parseSimpleFrontmatter, type FrontmatterFields } from "../utils/markdownLines.ts";

async function loadYamlReader() {
  try {
    const { frontmatterFields } = await import("../utils/frontmatterYaml.ts");
    return frontmatterFields;
  } catch (error) {
    reportError("load-frontmatter", error);
    throw error;
  }
}

/**
 * The fields of a frontmatter block, or of "" for none: null when its YAML cannot be read, and
 * "loading" while the YAML parser is on its way. That parser is nearly as large as the side panel's
 * own code, so only a block with more than flat fields asks for it.
 */
export function useFrontmatterFields(frontmatter: string): FrontmatterFields | null | "loading" {
  const simple = parseSimpleFrontmatter(frontmatter);
  const yaml = useQuery({
    queryKey: ["frontmatter-yaml"],
    queryFn: loadYamlReader,
    enabled: simple === "complex",
    staleTime: "static",
    retry: false,
    networkMode: "always",
  });
  if (simple !== "complex") return simple;
  if (yaml.isPending) return "loading";
  return yaml.data?.(frontmatter) ?? null;
}
