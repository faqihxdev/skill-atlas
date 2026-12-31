import type {
  Atlas,
  AtlasEdge,
  AtlasNode,
  EdgeKind,
  Evidence,
  Finding,
  Severity,
} from "../../../shared/atlas.ts";

/** Every reference from one node to another, merged across files. */
export interface Link {
  nodeId: string;
  kinds: EdgeKind[];
  /** At least one reference is a path or link; otherwise it is a mention by name. */
  explicit: boolean;
  evidence: Evidence[];
}

export interface AtlasIndex {
  atlas: Atlas;
  nodes: Map<string, AtlasNode>;
  outgoing: Map<string, Link[]>;
  incoming: Map<string, Link[]>;
  /** Findings that are not dismissed, by node. */
  openFindings: Map<string, Finding[]>;
  allFindings: Map<string, Finding[]>;
}

/** Edge kinds that describe how the system is wired, as opposed to what a file says. */
const STRUCTURAL: ReadonlySet<EdgeKind> = new Set(["loads", "registers", "lists"]);

export function isStructural(kind: EdgeKind): boolean {
  return STRUCTURAL.has(kind);
}

function addLink(map: Map<string, Link[]>, owner: string, other: string, edge: AtlasEdge): void {
  let links = map.get(owner);
  if (!links) {
    links = [];
    map.set(owner, links);
  }
  let link = links.find((candidate) => candidate.nodeId === other);
  if (!link) {
    link = { nodeId: other, kinds: [], explicit: false, evidence: [] };
    links.push(link);
  }
  if (!link.kinds.includes(edge.kind)) link.kinds.push(edge.kind);
  link.explicit ||= edge.explicit;
  link.evidence.push(...edge.evidence);
}

export function buildIndex(atlas: Atlas): AtlasIndex {
  const nodes = new Map(atlas.nodes.map((node) => [node.id, node]));
  const outgoing = new Map<string, Link[]>();
  const incoming = new Map<string, Link[]>();
  for (const edge of atlas.edges) {
    if (edge.kind === "file-ref" || edge.source === edge.target) continue;
    if (!nodes.has(edge.source) || !nodes.has(edge.target)) continue;
    addLink(outgoing, edge.source, edge.target, edge);
    addLink(incoming, edge.target, edge.source, edge);
  }
  const openFindings = new Map<string, Finding[]>();
  const allFindings = new Map<string, Finding[]>();
  for (const finding of atlas.findings) {
    const all = allFindings.get(finding.nodeId) ?? [];
    all.push(finding);
    allFindings.set(finding.nodeId, all);
    if (finding.dismissed) continue;
    const open = openFindings.get(finding.nodeId) ?? [];
    open.push(finding);
    openFindings.set(finding.nodeId, open);
  }
  return { atlas, nodes, outgoing, incoming, openFindings, allFindings };
}

type Highlight = "all" | "problems";

/** Whether a node belongs to the highlight the owner picked. Problems are errors and warnings. */
export function matchesHighlight(
  index: AtlasIndex,
  node: AtlasNode,
  highlight: Highlight,
): boolean {
  if (highlight === "all") return true;
  return (index.openFindings.get(node.id) ?? []).some((finding) => finding.severity !== "info");
}

export function countProblems(index: AtlasIndex): number {
  let count = 0;
  for (const node of index.atlas.nodes) {
    if (matchesHighlight(index, node, "problems")) count += 1;
  }
  return count;
}

export function countBySeverity(findings: readonly Finding[]): Record<Severity, number> {
  const counts: Record<Severity, number> = { error: 0, warning: 0, info: 0 };
  for (const finding of findings) counts[finding.severity] += 1;
  return counts;
}

/** True for Skill Atlas's own bundled setup skill installed by `install-skill`. */
function isBundledSetupSkill(node: AtlasNode): boolean {
  return node.kind === "skill" && node.bundled === true;
}

/** True when the atlas contains no user setup beyond Skill Atlas's own bundled setup skill. */
export function isEmptyAtlas(nodes: readonly AtlasNode[]): boolean {
  return !nodes.some((node) => !isBundledSetupSkill(node));
}

/** True when the atlas contains at least one user skill (excluding the bundled setup skill). */
export function hasUserSkills(nodes: readonly AtlasNode[]): boolean {
  return nodes.some((node) => node.kind === "skill" && !isBundledSetupSkill(node));
}
