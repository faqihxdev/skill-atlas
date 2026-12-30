import type {
  Atlas,
  AtlasNode,
  NodeKind,
  ProviderId,
  SkillNode,
  Visibility,
} from "../../../shared/atlas.ts";
import { PROVIDER_NAMES } from "../../../shared/providers.ts";

const number = new Intl.NumberFormat("en");
const relative = new Intl.RelativeTimeFormat("en", { numeric: "auto" });
const dateFormat = new Intl.DateTimeFormat("en", {
  day: "numeric",
  month: "short",
  year: "numeric",
});

export function formatNumber(value: number): string {
  return number.format(value);
}

export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes}\u00a0B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(bytes < 10 * 1024 ? 1 : 0)}\u00a0KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)}\u00a0MB`;
}

export function plural(count: number, one: string, many = `${one}s`): string {
  return `${formatNumber(count)}\u00a0${count === 1 ? one : many}`;
}

/** A skill's group, written as in a registry Group column: "Group / Sub-group". */
export function groupPath(node: SkillNode): string | null {
  const group = node.group?.name;
  if (!group) return null;
  const subgroup = node.group?.subgroup;
  return subgroup ? `${group} / ${subgroup}` : group;
}

/** The folder the server reads skills from first, as it reported it. */
export function firstSkillsFolder(atlas: Atlas): string {
  return atlas.skillRoots?.[0]?.path ?? atlas.agentsRoot;
}

export function formatDate(iso: string): string {
  const date = new Date(iso);
  return Number.isNaN(date.getTime()) ? iso : dateFormat.format(date);
}

export function formatRelative(iso: string, now = Date.now()): string {
  const seconds = Math.round((new Date(iso).getTime() - now) / 1000);
  const steps: [Intl.RelativeTimeFormatUnit, number][] = [
    ["year", 31_536_000],
    ["month", 2_592_000],
    ["day", 86_400],
    ["hour", 3600],
    ["minute", 60],
  ];
  for (const [unit, size] of steps) {
    if (Math.abs(seconds) >= size) return relative.format(Math.round(seconds / size), unit);
  }
  return "just now";
}

const KIND_LABEL: Record<NodeKind, string> = {
  skill: "Skill",
  mcp: "MCP server",
  tool: "Tool",
  doc: "File",
  provider: "Provider",
};

export const PROVIDER_LABEL: Record<ProviderId, string> = PROVIDER_NAMES;

export const VISIBILITY_LABEL: Record<Visibility, string> = {
  auto: "Loads on its own",
  manual: "Loads when you invoke it",
  hidden: "Hidden from the model",
  missing: "Not available",
};

/** How a skill loads, judged from what the providers actually do with it. */
export function loadingLabel(
  skill: SkillNode,
): "Loads on its own" | "Loads when you invoke it" | "Varies by provider" {
  const seen = Object.values(skill.visibility).filter((visibility) => visibility !== "missing");
  if (seen.length === 0) return skill.userInvoked ? "Loads when you invoke it" : "Loads on its own";
  const automatic = seen.filter((visibility) => visibility === "auto").length;
  if (automatic === seen.length) return "Loads on its own";
  if (automatic === 0) return "Loads when you invoke it";
  return "Varies by provider";
}

export function kindLabel(node: AtlasNode): string {
  if (node.kind !== "doc") return KIND_LABEL[node.kind];
  switch (node.role) {
    case "instructions":
      return "Shared instructions";
    case "registry":
      return "Registry";
    case "sync-list":
      return "Mac sync list";
    case "provider-rules":
      return "Provider instructions";
    case "note":
      return "Note";
  }
}

/** The path a person would paste: the folder for skills and tools, the file for docs. */
export function nodePath(node: AtlasNode): string | null {
  if (node.kind === "skill" || node.kind === "tool" || node.kind === "doc") return node.path;
  return null;
}

export function shortPath(abs: string, home: string): string {
  const normal = abs.replaceAll("\\", "/");
  const base = home.replaceAll("\\", "/");
  return normal.toLowerCase().startsWith(base.toLowerCase())
    ? `~${normal.slice(base.length)}`
    : normal;
}
