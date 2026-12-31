import type { Atlas, AtlasNode, NodeKind, ProviderId } from "../../../shared/atlas.ts";
import { hueOf, type KindHue } from "../../shared/ui/Marks.tsx";
import { isStructural, type AtlasIndex } from "../../shared/utils/atlasIndex.ts";
import { nodePath } from "../../shared/utils/format.ts";

export const CARD_SIZE: Record<NodeKind, { w: number; h: number }> = {
  provider: { w: 192, h: 38 },
  doc: { w: 192, h: 38 },
  skill: { w: 248, h: 40 },
  mcp: { w: 192, h: 38 },
  tool: { w: 192, h: 38 },
};

/** The starting zoom: every lane in view at 1440 px, labels still readable. */
export const READABLE_ZOOM = 0.75;

/** Clears the top-left control bar by 16 px. */
export const FIT_PADDING = {
  top: "68px",
  right: "36px",
  bottom: "36px",
  left: "36px",
} as const;

/** What a link needs from the card, or the folded group, at either of its ends. */
export interface LinkEnd {
  kind: NodeKind;
  /** The colour of links connecting to this card. */
  hue: KindHue;
  w: number;
  /** Height at rest: a card, or a folded group's bar. Links attach beside it. */
  h: number;
}

export interface VisualNode extends LinkEnd {
  id: string;
  node: AtlasNode;
}

/** One undirected map connection between two cards (or folded groups). */
export interface VisualEdge {
  id: string;
  source: string;
  target: string;
  /** Wiring between providers, the registry and what they load or list. */
  structural: boolean;
}

/** Past this many links from one card, separate lines into a group's skills only tangle. */
const HUB_LINK_LIMIT = 10;
/** Links from a hub into one open group that join into a line to its header. */
const JOINED_FROM = 3;

function visualNode(node: AtlasNode): VisualNode {
  const size = CARD_SIZE[node.kind];
  return { id: node.id, node, kind: node.kind, hue: hueOf(node), w: size.w, h: size.h };
}

export interface GraphOptions {
  /** Under a lens the card dimming already shows what the provider loads, so its wiring is not drawn. */
  lens: ProviderId | null;
  /** Skills inside a folded group, each with the ID of the group that stands in for it. */
  folded: ReadonlyMap<string, string>;
}

/** What the lens provider makes of a node: a short note for the card, and whether to dim it. */
export function lensView(
  index: AtlasIndex,
  node: AtlasNode,
  lens: ProviderId,
): { note: string | null; dim: boolean } {
  const providerId = `provider:${lens}`;
  switch (node.kind) {
    case "provider":
      return { note: null, dim: node.provider !== lens };
    case "skill": {
      const visibility = node.visibility[lens];
      if (visibility === undefined) return { note: "not tracked", dim: true };
      if (visibility === "auto") return { note: null, dim: false };
      if (visibility === "manual") return { note: "when invoked", dim: false };
      return { note: visibility === "hidden" ? "hidden" : "not linked", dim: true };
    }
    case "mcp":
      return { note: null, dim: !node.registeredIn.includes(lens) };
    case "doc": {
      const loaded = (index.incoming.get(node.id) ?? []).some(
        (link) => link.nodeId === providerId && link.kinds.includes("loads"),
      );
      return { note: null, dim: !loaded };
    }
    case "tool":
      return { note: null, dim: false };
  }
}

export function buildVisualNodes(
  index: AtlasIndex,
  folded: ReadonlyMap<string, string>,
): VisualNode[] {
  return index.atlas.nodes.filter((node) => !folded.has(node.id)).map((node) => visualNode(node));
}

export function buildVisualEdges(
  index: AtlasIndex,
  byId: ReadonlyMap<string, VisualNode>,
  options: GraphOptions,
): VisualEdge[] {
  const groups = new Set(options.folded.values());
  /** The card at an end, or the folded group that holds it. */
  const endOf = (id: string) => options.folded.get(id) ?? id;

  const edges = new Map<string, VisualEdge & { allStructural: boolean }>();
  for (const atlasEdge of index.atlas.edges) {
    // A reference between two files lives inside the skills' panels; the map shows no files.
    if (atlasEdge.kind === "file-ref") continue;
    // Drop links touching lens-excluded nodes before folding so a folded group that also holds a
    // loaded skill cannot inherit an excluded member's link.
    if (options.lens !== null) {
      const sourceNode = index.nodes.get(atlasEdge.source);
      const targetNode = index.nodes.get(atlasEdge.target);
      if (
        !sourceNode ||
        !targetNode ||
        lensView(index, sourceNode, options.lens).dim ||
        lensView(index, targetNode, options.lens).dim
      ) {
        continue;
      }
    }
    const rawSource = endOf(atlasEdge.source);
    const rawTarget = endOf(atlasEdge.target);
    // A link back into its own card, or between skills of one folded group, has nowhere to go.
    if (rawSource === rawTarget) continue;
    if (!(byId.has(rawSource) || groups.has(rawSource))) continue;
    if (!(byId.has(rawTarget) || groups.has(rawTarget))) continue;

    if (atlasEdge.kind === "loads" && byId.get(rawTarget)?.node.kind === "doc") {
      // Which instruction files a provider reads is shown; under a lens, only that provider's.
      if (options.lens !== null && rawSource !== `provider:${options.lens}`) continue;
    } else if (options.lens !== null && isStructural(atlasEdge.kind)) {
      continue; // Under a lens the card dimming carries the wiring, so none of it is drawn.
    }

    // Collapse one-way and mutual connections between two cards into a single undirected line.
    const [source, target] =
      rawSource < rawTarget ? [rawSource, rawTarget] : [rawTarget, rawSource];
    const id = `${source}|${target}`;
    const existing = edges.get(id);
    if (existing) {
      existing.allStructural &&= isStructural(atlasEdge.kind);
    } else {
      edges.set(id, {
        id,
        source,
        target,
        structural: false,
        allStructural: isStructural(atlasEdge.kind),
      });
    }
  }

  return [...edges.values()].map(({ allStructural, ...edge }) => ({
    ...edge,
    structural: allStructural,
  }));
}

/**
 * The links of one card, folded group or hub, each drawn outward from it. A hub draws one line to
 * the header of every other open group where it links several skills, whose own cards show which.
 */
export function linksFrom(
  hub: string,
  edges: readonly VisualEdge[],
  /** Skills in a framed group, each with the ID of its group. */
  groupOf: ReadonlyMap<string, string>,
): VisualEdge[] {
  const outward = edges.flatMap((edge) => {
    if (edge.source !== hub && edge.target !== hub) return [];
    const target = edge.source === hub ? edge.target : edge.source;
    return [{ ...edge, id: `${hub}|${target}`, source: hub, target }];
  });
  if (outward.length <= HUB_LINK_LIMIT) return outward;
  const into = new Map<string, number>();
  for (const { target } of outward) {
    const group = groupOf.get(target);
    if (group !== undefined && group !== groupOf.get(hub)) {
      into.set(group, (into.get(group) ?? 0) + 1);
    }
  }
  const lines = new Map<string, VisualEdge>();
  for (const edge of outward) {
    const group = groupOf.get(edge.target);
    const joined = group !== undefined && (into.get(group) ?? 0) >= JOINED_FROM;
    const target = joined ? group : edge.target;
    const id = `${hub}|${target}`;
    const structural = edge.structural && (lines.get(id)?.structural ?? true);
    lines.set(id, { id, source: hub, target, structural });
  }
  return [...lines.values()];
}

/**
 * Labels duplicate same-lane cards in a project workspace with either the project name or
 * `Global`, comparing each node's real path against `scope.path` so global provider docs like
 * `doc:@opencode/AGENTS.md` are never mislabeled as project files.
 */
export function duplicateCardOrigins(
  nodes: readonly AtlasNode[],
  scope: Pick<Atlas, "scope">["scope"],
): Map<string, string> {
  const map = new Map<string, string>();
  if (!scope?.path) return map;
  const projectRoot = scope.path.replaceAll("\\", "/").replace(/\/+$/, "").toLowerCase();
  const inProject = (node: AtlasNode): boolean => {
    const raw = nodePath(node)?.replaceAll("\\", "/").replace(/\/+$/, "").toLowerCase();
    return raw !== undefined && (raw === projectRoot || raw.startsWith(`${projectRoot}/`));
  };
  const byKey = new Map<string, AtlasNode[]>();
  for (const node of nodes) {
    const shown = node.kind === "doc" ? node.name.replace(/^notes\//, "") : node.name;
    const key = `${node.kind}:${node.kind === "doc" && node.role === "note" ? "note" : "main"}:${shown}`;
    const list = byKey.get(key);
    if (list) list.push(node);
    else byKey.set(key, [node]);
  }
  for (const list of byKey.values()) {
    if (list.length < 2) continue;
    const tagged = list.map((node) => ({ node, local: inProject(node) }));
    if (!tagged.some((item) => item.local)) continue;
    for (const { node, local } of tagged) {
      map.set(node.id, local ? scope.name : "Global");
    }
  }
  return map;
}
