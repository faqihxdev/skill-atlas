import type { Atlas, AtlasNode, Finding, Severity } from "../../../shared/atlas.ts";
import type { FindingFilter } from "../state/ui.ts";
import { hueOf, type KindHue } from "../ui/Marks.tsx";
import { countBySeverity } from "./atlasIndex.ts";
import { nodePath, shortPath } from "./format.ts";

/** The summary's lanes, in the order the map draws them. */
const LANES: readonly { id: KindHue; label: string }[] = [
  { id: "provider", label: "Providers" },
  { id: "doc", label: "Instructions" },
  { id: "note", label: "Note files" },
  { id: "skill", label: "Skills" },
  { id: "mcp", label: "MCP servers" },
  { id: "tool", label: "Tools" },
];

export const SEVERITIES = ["error", "warning", "info"] as const satisfies readonly Severity[];

/** With this few findings open, every lane that has some starts open. */
const OPEN_ALL_UP_TO = 3;

export interface LedgerItem {
  node: AtlasNode;
  /** Errors, then warnings, then notes, leaving out what the severity filter hides. */
  open: Finding[];
  /** Empty unless dismissed findings are shown; the severity filter does not apply to them. */
  dismissed: Finding[];
}

export interface LedgerLane {
  id: KindHue;
  label: string;
  /** Every mapped item in the lane, with findings or without. */
  nodes: AtlasNode[];
  /** The items with findings to show. */
  items: LedgerItem[];
  /** Nothing in the lane is open, whatever the severity filter hides. */
  clean: boolean;
}

/** Names a lane's header among the focus stops of the summary. */
export function laneStop(lane: KindHue): string {
  return `lane:${lane}`;
}

/**
 * Summary findings with duplicate broken-config notes removed while the dedicated banner is up.
 */
export function summaryFindings(
  atlas: Pick<Atlas, "findings" | "configError">,
): readonly Finding[] {
  if (!atlas.configError) return atlas.findings;
  return atlas.findings.filter((finding) => finding.rule !== "setup-config-invalid");
}

/** The severity filter in effect: it applies only while two or more severities are open. */
export function effectiveFilter(
  findings: readonly Finding[],
  filter: FindingFilter,
): FindingFilter {
  const counts = countBySeverity(findings.filter((finding) => !finding.dismissed));
  const levels = SEVERITIES.filter((severity) => counts[severity] > 0);
  return filter !== "all" && levels.length >= 2 && counts[filter] > 0 ? filter : "all";
}

/**
 * The summary's rows: findings under the item they belong to, items under their map lane. Items run
 * by their worst finding, then scan order. Dismissed findings count towards that place, so an item
 * holds it while its findings are dismissed one by one.
 */
export function buildLedger(
  nodes: ReadonlyMap<string, AtlasNode>,
  findings: readonly Finding[],
  filter: FindingFilter,
  showDismissed: boolean,
): LedgerLane[] {
  const active = effectiveFilter(findings, filter);
  const items = new Map<string, LedgerItem>();
  const unclean = new Set<KindHue>();
  for (const severity of SEVERITIES) {
    for (const finding of findings) {
      const node = nodes.get(finding.nodeId);
      if (!node || finding.severity !== severity) continue;
      let item = items.get(node.id);
      if (!item) {
        item = { node, open: [], dismissed: [] };
        items.set(node.id, item);
      }
      if (finding.dismissed) {
        if (showDismissed) item.dismissed.push(finding);
        continue;
      }
      unclean.add(hueOf(node));
      if (active === "all" || severity === active) item.open.push(finding);
    }
  }
  const shown = [...items.values()].filter(
    (item) => item.open.length > 0 || item.dismissed.length > 0,
  );
  const all = [...nodes.values()];
  return LANES.map(({ id, label }) => ({
    id,
    label,
    nodes: all.filter((node) => hueOf(node) === id),
    items: shown.filter((item) => hueOf(item.node) === id),
    clean: !unclean.has(id),
  })).filter((lane) => lane.nodes.length > 0);
}

/**
 * The lanes that start open: all of them while few findings are open, otherwise the first that
 * holds an error, or the first with anything open.
 */
export function lanesOpenAtFirst(
  lanes: readonly LedgerLane[],
  openCount: number,
): ReadonlySet<KindHue> {
  if (openCount <= OPEN_ALL_UP_TO) return new Set(lanes.map((lane) => lane.id));
  const first =
    lanes.find((lane) =>
      lane.items.some((item) => item.open.some((finding) => finding.severity === "error")),
    ) ?? lanes.find((lane) => lane.items.some((item) => item.open.length > 0));
  return new Set(first ? [first.id] : []);
}

/** Open findings in the exact display order of the summary for the active severity filter. */
export function orderedSummaryFindings(
  nodes: ReadonlyMap<string, AtlasNode>,
  findings: readonly Finding[],
  filter: FindingFilter,
): Finding[] {
  return buildLedger(nodes, findings, filter, false).flatMap((lane) =>
    lane.items.flatMap((item) => item.open),
  );
}

/** The folder an item sits in, from the project's name in a workspace or from `~`. */
function itemFolder(node: AtlasNode, atlas: Pick<Atlas, "home" | "scope">): string | null {
  const path = nodePath(node)?.replaceAll("\\", "/");
  if (!path) return null;
  const folder = path.endsWith(`/${node.name}`)
    ? path.slice(0, -node.name.length - 1)
    : path.slice(0, path.lastIndexOf("/"));
  const project = atlas.scope?.path?.replaceAll("\\", "/");
  if (
    atlas.scope &&
    project &&
    `${folder}/`.toLowerCase().startsWith(`${project}/`.toLowerCase())
  ) {
    return `${atlas.scope.name}${folder.slice(project.length)}`;
  }
  return shortPath(folder, atlas.home);
}

/** The folder of every item whose name another item in its lane has too, by node ID. */
export function sharedNameFolders(
  nodes: readonly AtlasNode[],
  atlas: Pick<Atlas, "home" | "scope">,
): ReadonlyMap<string, string> {
  const uses = new Map<string, number>();
  for (const node of nodes) {
    const key = `${hueOf(node)}:${node.name}`;
    uses.set(key, (uses.get(key) ?? 0) + 1);
  }
  const folders = new Map<string, string>();
  for (const node of nodes) {
    const key = `${hueOf(node)}:${node.name}`;
    const folder = (uses.get(key) ?? 0) > 1 ? itemFolder(node, atlas) : null;
    if (folder) folders.set(node.id, folder);
  }
  return folders;
}

/** Checks about one path or name, which is the only thing their detail puts in code marks. */
const TARGET_RULES: ReadonlySet<string> = new Set([
  "broken-skill-reference",
  "broken-file-reference",
  "broken-link",
  "missing-path",
  "unknown-mcp-server",
  "registry-stale-row",
  "mac-sync-unknown",
]);

/** The path or name a finding is about, where it says more on one line than the detail does. */
export function findingTarget(finding: Finding): string | null {
  if (finding.rule === "unreferenced-file") return finding.file;
  if (
    finding.rule === "provider-wiring" ||
    finding.rule.endsWith("-dangling-link") ||
    finding.rule.endsWith("-only-skill")
  ) {
    return (
      /^([~/].+?)(?=\s+(?:has no counterpart|is a link whose|is missing|is not a link|does not|could not be read)\b)/.exec(
        finding.detail,
      )?.[1] ?? null
    );
  }
  if (!TARGET_RULES.has(finding.rule)) return null;
  // From the first mark to the last: the path itself can hold a backtick.
  return /`(.+)`/.exec(finding.detail)?.[1] ?? null;
}
