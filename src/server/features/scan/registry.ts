import { groupParts } from "../../../shared/groups.ts";
import type { RegistryMcpRow, RegistrySkillRow } from "../../shared/model.ts";

interface TableRow {
  cells: string[];
  line: number;
}

interface Table {
  header: string[];
  rows: TableRow[];
}

function splitRow(line: string): string[] {
  const inner = line.trim().replace(/^\|/, "").replace(/\|$/, "");
  return inner.split(/(?<!\\)\|/).map((cell) => cell.trim());
}

function parseTables(text: string): Table[] {
  const tables: Table[] = [];
  const lines = text.split("\n");
  for (let i = 0; i < lines.length - 1; i += 1) {
    const head = lines[i] ?? "";
    const divider = lines[i + 1] ?? "";
    if (!head.trim().startsWith("|") || !/^\s*\|[\s:|-]+\|\s*$/.test(divider)) continue;
    const table: Table = { header: splitRow(head).map((cell) => cell.toLowerCase()), rows: [] };
    let j = i + 2;
    while (j < lines.length && (lines[j] ?? "").trim().startsWith("|")) {
      table.rows.push({ cells: splitRow(lines[j] ?? ""), line: j + 1 });
      j += 1;
    }
    tables.push(table);
    i = j;
  }
  return tables;
}

function linkParts(cell: string): { label: string; href: string | null } {
  const match = /\[([^\]]+)\]\(<?([^)>]+)>?\)/.exec(cell);
  if (match?.[1]) return { label: match[1].trim(), href: match[2]?.trim() ?? null };
  return { label: cell.replaceAll("`", "").trim(), href: null };
}

function yesNo(cell: string): boolean | null {
  const value = cell.trim().toLowerCase();
  if (value === "yes") return true;
  if (value === "no") return false;
  return null;
}

/** Index of the first header among `names`, so columns can come in any order. */
function columnOf(table: Table, ...names: string[]): number {
  return table.header.findIndex((cell) => names.includes(cell));
}

export interface Registry {
  skills: RegistrySkillRow[];
  mcps: RegistryMcpRow[];
  /** Servers that ship with a provider's own app. The atlas leaves them out. */
  builtInMcps: string[];
}

export function parseRegistry(text: string): Registry {
  const registry: Registry = { skills: [], mcps: [], builtInMcps: [] };
  for (const table of parseTables(text)) {
    const first = table.header[0] ?? "";
    const skill = columnOf(table, "skill");
    if (skill !== -1) {
      const group = columnOf(table, "group");
      const customized = columnOf(table, "customized", "customised");
      const notes = columnOf(table, "source and notes", "notes");
      const cell = (row: TableRow, column: number) =>
        column === -1 ? "" : (row.cells[column] ?? "");
      for (const row of table.rows) {
        const { label, href } = linkParts(cell(row, skill));
        const folder = href ? (/skills\/([^/]+)\//.exec(href)?.[1] ?? null) : null;
        registry.skills.push({
          label,
          folder,
          customized: yesNo(cell(row, customized)),
          notes: cell(row, notes),
          ...groupParts(cell(row, group)),
          line: row.line,
        });
      }
    } else if (first === "server id") {
      for (const row of table.rows) {
        const id = linkParts(row.cells[0] ?? "").label;
        if (/^built[\s-]?in\b/i.test(row.cells[1] ?? "")) {
          registry.builtInMcps.push(id);
          continue;
        }
        registry.mcps.push({
          id,
          customization: row.cells[1] ?? "",
          source: (row.cells[2] ?? "").replaceAll("`", ""),
          location: (row.cells[3] ?? "").replaceAll("`", ""),
          line: row.line,
        });
      }
    }
  }
  return registry;
}
