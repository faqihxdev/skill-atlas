import type { NodeKind } from "../../../shared/atlas.ts";
import type { KindHue } from "../../shared/ui/Marks.tsx";

export interface LayoutNode {
  id: string;
  kind: NodeKind;
  name: string;
  w: number;
  h: number;
  /** Keeps kinds of files grouped inside a column; neighbour sorting runs within each bucket. */
  bucket?: number;
  /** True for notes (`notes/*.md`), stacked below core instruction files. */
  isNote?: boolean;
}

export interface LayoutEdge {
  source: string;
  target: string;
}

export interface LayoutGroup {
  id: string;
  /** Folded to its header: its skills get no place on the map. */
  collapsed: boolean;
  /** Skill IDs in order, by sub-group. A group without sub-groups has one, with a null name. */
  subgroups: { name: string | null; ids: string[] }[];
}

interface MapLabel {
  id: string;
  text: string;
  /** Number of cards in this lane, shown in brackets beside the lane's name. */
  count?: number;
  /** A lane's name, or the name of a sub-group heading a column inside a group. */
  level: "lane" | "subgroup";
  /** The hue(s) of what this lane holds, shown as coloured dots beside the label. */
  kinds: KindHue[];
  /** The group whose frame holds a sub-group heading. */
  group?: string;
  x: number;
  y: number;
}

interface FrameBox {
  id: string;
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface Layout {
  /** Where each card goes. Skills inside a folded group have none. */
  positions: Map<string, { x: number; y: number }>;
  /** Column index per card and frame, used to stagger the entrance. */
  columns: Map<string, number>;
  labels: MapLabel[];
  /** One frame per group, top to bottom; none when no skill has a group. */
  frames: FrameBox[];
}

/** Height of a group's header row, and of the whole group while it is folded. */
export const GROUP_HEAD = 40;

const COLUMN_GAP = 34;
const ROW_GAP = 10;
const LABEL_OFFSET = 40;
/** Space between the providers and the files below them, with room for the lane label. */
const STACK_GAP = 76;
const SWEEPS = 4;
/** More skill columns than this make the map too wide to read when it is fitted to the window. */
const MAX_SKILL_COLUMNS = 3;
/** Inside a group frame: the padding on every side of the body, below the header's rule. */
export const FRAME_PAD = 12;
const CELL_GAP = 32;
/** Room for a sub-group's name above its column. */
const SUBGROUP_HEAD = 26;
/** Between rows of sub-groups inside a group, and between groups. */
const GRID_ROW_GAP = 14;
const GROUP_GAP = 16;

type Positions = Map<string, { x: number; y: number }>;

function stack(column: LayoutNode[], x: number, top: number, positions: Positions): number {
  let y = top;
  for (const node of column) {
    positions.set(node.id, { x, y });
    y += node.h + ROW_GAP;
  }
  return column.length > 0 ? y - ROW_GAP : top;
}

/** How many columns a group asks for: one per sub-group, or one per skill when it has none. */
function columnsWanted(group: LayoutGroup): number {
  const named = group.subgroups.filter((subgroup) => subgroup.name !== null).length;
  return named > 0
    ? named
    : group.subgroups.reduce((sum, subgroup) => sum + subgroup.ids.length, 0);
}

/** A group's columns: its sub-groups, or its skills split into balanced columns, read downward. */
function cellsOf(group: LayoutGroup, columns: number): { name: string | null; ids: string[] }[] {
  if (group.subgroups.some((subgroup) => subgroup.name !== null)) return group.subgroups;
  const ids = group.subgroups.flatMap((subgroup) => subgroup.ids);
  const perColumn = Math.max(1, Math.ceil(ids.length / columns));
  const cells: { name: null; ids: string[] }[] = [];
  for (let start = 0; start < ids.length; start += perColumn) {
    cells.push({ name: null, ids: ids.slice(start, start + perColumn) });
  }
  return cells;
}

interface LanePlan {
  x: number;
  /** Width of open group frames. */
  w: number;
  /**
   * Width of folded group bars. A bar ends where the first column of skills ends, so its links run
   * down the gutter beside that column, never through the cards of the open groups below.
   */
  foldedW: number;
  columns: number;
  skillW: number;
  framed: boolean;
}

interface Placed {
  positions: Positions;
  columns: Map<string, number>;
  labels: MapLabel[];
  frames: FrameBox[];
}

/**
 * Stacks the groups down the Skills lane. Inside a group, sub-groups sit side by side, up to
 * `plan.columns` to a row, each a column of skills under its name.
 */
function placeSkills(
  groups: LayoutGroup[],
  plan: LanePlan,
  byId: ReadonlyMap<string, LayoutNode>,
  open: (group: LayoutGroup) => boolean,
): Placed {
  const placed: Placed = { positions: new Map(), columns: new Map(), labels: [], frames: [] };
  let top = 0;
  for (const group of groups) {
    if (plan.framed && !open(group)) {
      placed.frames.push({ id: group.id, x: plan.x, y: top, w: plan.foldedW, h: GROUP_HEAD });
      placed.columns.set(group.id, 1);
      top += GROUP_HEAD + GROUP_GAP;
      continue;
    }
    const left = plan.framed ? plan.x + FRAME_PAD : plan.x;
    const cells = cellsOf(group, plan.columns);
    const named = cells.some((cell) => cell.name !== null);
    let rowTop = plan.framed ? top + GROUP_HEAD + FRAME_PAD : top;
    let bottom = rowTop;
    for (let start = 0; start < cells.length; start += plan.columns) {
      cells.slice(start, start + plan.columns).forEach((cell, index) => {
        const x = left + index * (plan.skillW + CELL_GAP);
        if (named) {
          placed.labels.push({
            id: `${group.id}/${start + index}`,
            text: cell.name ?? "",
            level: "subgroup",
            kinds: [],
            group: group.id,
            x,
            y: rowTop,
          });
        }
        const column = cell.ids.flatMap((id) => byId.get(id) ?? []);
        const cardsTop = named ? rowTop + SUBGROUP_HEAD : rowTop;
        bottom = Math.max(bottom, stack(column, x, cardsTop, placed.positions));
        for (const node of column) placed.columns.set(node.id, 1 + index);
      });
      rowTop = bottom + GRID_ROW_GAP;
    }
    if (plan.framed) {
      const h = bottom + FRAME_PAD - top;
      placed.frames.push({ id: group.id, x: plan.x, y: top, w: plan.w, h });
      placed.columns.set(group.id, 1);
      top += h + GROUP_GAP;
    } else {
      top = bottom + GROUP_GAP;
    }
  }
  return placed;
}

export function computeLayout(
  nodes: LayoutNode[],
  edges: LayoutEdge[],
  lane: { framed: boolean; groups: LayoutGroup[] },
): Layout {
  const byId = new Map(nodes.map((node) => [node.id, node]));
  const neighbours = new Map<string, string[]>();
  for (const edge of edges) {
    if (edge.source === edge.target || !byId.has(edge.source) || !byId.has(edge.target)) continue;
    neighbours.set(edge.source, [...(neighbours.get(edge.source) ?? []), edge.target]);
    neighbours.set(edge.target, [...(neighbours.get(edge.target) ?? []), edge.source]);
  }

  const byName = (a: LayoutNode, b: LayoutNode) => a.name.localeCompare(b.name);
  const byBucketAndName = (a: LayoutNode, b: LayoutNode) =>
    (a.bucket ?? 0) - (b.bucket ?? 0) || byName(a, b);
  const inKind = (wanted: NodeKind) =>
    nodes.filter((node) => node.kind === wanted).sort(byBucketAndName);
  const providers = inKind("provider");
  const allDocs = inKind("doc");
  const docs = allDocs.filter((node) => !node.isNote);
  const notes = allDocs.filter((node) => node.isNote);
  const mcps = inKind("mcp");
  const tools = inKind("tool");
  const groups = lane.groups.filter((group) => group.subgroups.some((sub) => sub.ids.length > 0));

  // Providers, instructions and notes share the first column, and MCP servers and tools share the
  // last column, keeping each colour and file type grouped and the map narrow.
  const firstWidth = Math.max(
    0,
    ...providers.map((node) => node.w),
    ...allDocs.map((node) => node.w),
  );
  const skillW = Math.max(0, ...inKind("skill").map((node) => node.w));
  const foldedW = FRAME_PAD + skillW;
  const widthFor = (columns: number) => {
    const cellsW = columns * skillW + (columns - 1) * CELL_GAP;
    return lane.framed ? cellsW + 2 * FRAME_PAD : cellsW;
  };
  const settledCols = Math.min(MAX_SKILL_COLUMNS, Math.max(1, ...groups.map(columnsWanted)));
  const openGroups = lane.framed ? groups.filter((group) => !group.collapsed) : groups;
  const visibleCols =
    openGroups.length > 0
      ? Math.min(MAX_SKILL_COLUMNS, Math.max(1, ...openGroups.map(columnsWanted)))
      : 1;
  const laneX = firstWidth > 0 ? firstWidth + COLUMN_GAP : 0;
  const settledPlan: LanePlan = {
    x: laneX,
    w: groups.length === 0 ? 0 : widthFor(settledCols),
    foldedW,
    columns: settledCols,
    skillW,
    framed: lane.framed,
  };
  const visibleLaneW =
    groups.length === 0
      ? 0
      : lane.framed && openGroups.length === 0
        ? foldedW
        : Math.max(lane.framed ? foldedW : 0, widthFor(visibleCols));
  const visiblePlan: LanePlan = {
    x: laneX,
    w: groups.length === 0 ? 0 : widthFor(visibleCols),
    foldedW,
    columns: visibleCols,
    skillW,
    framed: lane.framed,
  };
  const settledTargetsX = settledPlan.w > 0 ? laneX + settledPlan.w + COLUMN_GAP : laneX;
  const targetsX = visibleLaneW > 0 ? laneX + visibleLaneW + COLUMN_GAP : laneX;

  const positions: Positions = new Map();
  const providersBottom = stack(providers, 0, 0, positions);
  const docsTop = providers.length > 0 ? providersBottom + STACK_GAP : 0;
  const docsBottom = stack(docs, 0, docsTop, positions);
  const notesTop = docs.length > 0 ? docsBottom + STACK_GAP : docsTop;
  const mcpsBottom = stack(mcps, settledTargetsX, 0, positions);
  const toolsTop = mcps.length > 0 ? mcpsBottom + STACK_GAP : 0;

  // Order instructions, notes, MCP servers and tools by where their neighbours sit, staying within
  // each section and bucket so colours and file types never mix. Skills are placed as if every
  // group were open, so folding a group never reorders.
  const settled = placeSkills(groups, settledPlan, byId, () => true).positions;
  for (const [id, place] of settled) positions.set(id, place);
  stack(notes, 0, notesTop, positions);
  stack(tools, settledTargetsX, toolsTop, positions);
  const centre = (id: string): number => (positions.get(id)?.y ?? 0) + (byId.get(id)?.h ?? 0) / 2;
  const sideSections: { nodes: LayoutNode[]; x: number; top: number }[] = [
    { nodes: docs, x: 0, top: docsTop },
    { nodes: notes, x: 0, top: notesTop },
    { nodes: mcps, x: settledTargetsX, top: 0 },
    { nodes: tools, x: settledTargetsX, top: toolsTop },
  ];
  for (let sweep = 0; sweep < SWEEPS; sweep += 1) {
    const order = sweep % 2 === 0 ? sideSections : [...sideSections].reverse();
    for (const section of order) {
      const column = section.nodes;
      if (column.length === 0) continue;
      const inColumn = new Set(column.map((node) => node.id));
      const weight = new Map<string, number>();
      for (const node of column) {
        const others = (neighbours.get(node.id) ?? []).filter((id) => !inColumn.has(id));
        const mean =
          others.length === 0
            ? centre(node.id)
            : others.reduce((sum, id) => sum + centre(id), 0) / others.length;
        weight.set(node.id, mean);
      }
      column.sort(
        (a, b) =>
          (a.bucket ?? 0) - (b.bucket ?? 0) ||
          (weight.get(a.id) ?? 0) - (weight.get(b.id) ?? 0) ||
          byName(a, b),
      );
      stack(column, section.x, section.top, positions);
    }
  }

  // Folded groups narrow the Skills lane, so MCP servers and tools move in beside it.
  for (const id of settled.keys()) positions.delete(id);
  stack(mcps, targetsX, 0, positions);
  stack(tools, targetsX, toolsTop, positions);
  const skills = placeSkills(groups, visiblePlan, byId, (group) => !group.collapsed);
  for (const [id, place] of skills.positions) positions.set(id, place);

  const columnOf = new Map<string, number>(skills.columns);
  for (const node of [...providers, ...allDocs]) columnOf.set(node.id, 0);
  for (const node of [...mcps, ...tools]) columnOf.set(node.id, 1 + visibleCols);

  const labels: MapLabel[] = [];
  const laneLabel = (
    id: string,
    text: string,
    kinds: KindHue[],
    count: number,
    x: number,
    y: number,
  ) => labels.push({ id, text, count, level: "lane", kinds, x, y });
  const skillCount = groups.reduce(
    (sum, group) => sum + group.subgroups.reduce((total, sub) => total + sub.ids.length, 0),
    0,
  );
  if (providers.length > 0)
    laneLabel("lane:providers", "Providers", ["provider"], providers.length, 0, -LABEL_OFFSET);
  if (docs.length > 0) {
    laneLabel("lane:docs", "Instructions", ["doc"], docs.length, 0, docsTop - LABEL_OFFSET);
  }
  if (notes.length > 0) {
    laneLabel("lane:notes", "Notes", ["note"], notes.length, 0, notesTop - LABEL_OFFSET);
  }
  if (groups.length > 0) {
    laneLabel("lane:skills", "Skills", ["skill"], skillCount, laneX, -LABEL_OFFSET);
  }
  if (mcps.length > 0) {
    laneLabel("lane:mcps", "MCP servers", ["mcp"], mcps.length, targetsX, -LABEL_OFFSET);
  }
  if (tools.length > 0) {
    laneLabel("lane:tools", "Tools", ["tool"], tools.length, targetsX, toolsTop - LABEL_OFFSET);
  }
  labels.push(...skills.labels);

  return { positions, columns: columnOf, labels, frames: skills.frames };
}
