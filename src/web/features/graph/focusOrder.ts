import type { AtlasNode, DocRole, NodeKind } from "../../../shared/atlas.ts";
import type { MapFocus } from "../../shared/state/ui.ts";
import { isStructural, matchesHighlight, type AtlasIndex } from "../../shared/utils/atlasIndex.ts";
import { groupSkills, type SkillLane } from "../../shared/utils/skillGroups.ts";
import { computeLayout, type Layout, type LayoutEdge, type LayoutNode } from "./layout.ts";
import { CARD_SIZE, lensView } from "./model.ts";

/** Keeps instructions, registry/sync files and notes grouped in the left column. */
const DOC_BUCKET: Record<DocRole, number> = {
  instructions: 0,
  "provider-rules": 0,
  registry: 1,
  "sync-list": 1,
  note: 2,
};

/** The map's columns of kinds, left to right. */
const LANE: Record<NodeKind, number> = { provider: 0, doc: 0, skill: 1, mcp: 2, tool: 2 };

interface MapPlan {
  lane: SkillLane;
  nodes: LayoutNode[];
  edges: LayoutEdge[];
  /** Where every card sits while all groups are open. */
  layout: Layout;
}

const plans = new WeakMap<AtlasIndex, MapPlan>();

/**
 * What the map lays out, worked out once per scan. It follows what the files say, never the
 * selection or the folds, so clicking around moves nothing and the step order never shifts.
 */
export function mapPlan(index: AtlasIndex): MapPlan {
  const known = plans.get(index);
  if (known) return known;
  const lane = groupSkills(index.atlas.nodes);
  const nodes = index.atlas.nodes.map((node) => ({
    id: node.id,
    kind: node.kind,
    name: node.name,
    ...CARD_SIZE[node.kind],
    ...(node.kind === "doc" ? { bucket: DOC_BUCKET[node.role], isNote: node.role === "note" } : {}),
  }));
  const merged = new Map<string, LayoutEdge>();
  for (const edge of index.atlas.edges) {
    if (isStructural(edge.kind) || edge.source === edge.target) continue;
    merged.set(`${edge.source}|${edge.target}`, { source: edge.source, target: edge.target });
  }
  const edges = [...merged.values()];
  const plan = {
    lane,
    nodes,
    edges,
    layout: computeLayout(nodes, edges, {
      framed: lane.framed,
      groups: lane.groups.map(({ id, subgroups }) => ({ id, subgroups, collapsed: false })),
    }),
  };
  plans.set(index, plan);
  return plan;
}

function keptBy(index: AtlasIndex, focus: MapFocus): (node: AtlasNode) => boolean {
  switch (focus.kind) {
    case "chat": {
      const ids = new Set(focus.nodeIds);
      return (node) => ids.has(node.id);
    }
    case "problems":
      return (node) => matchesHighlight(index, node, "problems");
    case "lens":
      return (node) => !lensView(index, node, focus.provider).dim;
  }
}

/** The cards a focus keeps lit, lane by lane from the left and each lane from the top down. */
export function focusOrder(index: AtlasIndex, focus: MapFocus): string[] {
  const { positions } = mapPlan(index).layout;
  const placeOf = (id: string) => positions.get(id) ?? { x: 0, y: 0 };
  return index.atlas.nodes
    .filter(keptBy(index, focus))
    .sort((a, b) => {
      const at = placeOf(a.id);
      const bt = placeOf(b.id);
      return LANE[a.kind] - LANE[b.kind] || at.y - bt.y || at.x - bt.x || a.id.localeCompare(b.id);
    })
    .map((node) => node.id);
}

/** The next card of a focus from `current`, round both ends, or null with nothing to step through. */
export function nextFocusStep(
  index: AtlasIndex,
  focus: MapFocus | null,
  current: string | null,
  delta: -1 | 1,
): string | null {
  if (focus === null || focus.kind === "lens") return null;
  const ids = focusOrder(index, focus);
  if (ids.length < 2) return null;
  const at = current === null ? -1 : ids.indexOf(current);
  if (at === -1) return ids.at(delta > 0 ? 0 : -1) ?? null;
  return ids[(at + delta + ids.length) % ids.length] ?? null;
}
