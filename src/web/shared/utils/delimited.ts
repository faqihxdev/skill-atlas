export type Delimiter = "," | "\t" | ";";

interface DelimitedRow {
  /** 1-based first source line of this record. */
  startLine: number;
  /** 1-based last source line of this record (differs from `startLine` on embedded newlines). */
  endLine: number;
  cells: string[];
}

export interface DelimitedTable {
  delimiter: Delimiter;
  formatLabel: "CSV" | "TSV";
  header: DelimitedRow | null;
  rows: DelimitedRow[];
  columnCount: number;
}

/** Picks the delimiter from the file extension, falling back to `;` for semicolon-separated CSVs. */
export function delimiterForPath(filePath: string, sampleText?: string): Delimiter {
  if (/\.(?:tsv|tab)$/i.test(filePath)) return "\t";
  if (sampleText) {
    const firstLine = sampleText.replace(/^\uFEFF/, "").split(/\r?\n/, 1)[0] ?? "";
    if (!firstLine.includes(",") && (firstLine.match(/;/g)?.length ?? 0) >= 2) return ";";
  }
  return ",";
}

/**
 * Parses RFC 4180 delimited text (CSV/TSV) into header + data rows while recording each record's
 * 1-based `[startLine, endLine]` span in the original file for line-targeted jumps.
 */
export function parseDelimited(text: string, delimiter: Delimiter): DelimitedTable {
  const input = text.startsWith("\uFEFF") ? text.slice(1) : text;
  const formatLabel: "CSV" | "TSV" = delimiter === "\t" ? "TSV" : "CSV";
  if (input.trim() === "") {
    return { delimiter, formatLabel, header: null, rows: [], columnCount: 0 };
  }

  const records: DelimitedRow[] = [];
  let row: string[] = [];
  let field = "";
  let inQuotes = false;
  let fieldStart = true;
  let line = 1;
  let recordStartLine = 1;
  let hasContent = false;

  const pushRecord = (endLine: number) => {
    row.push(field);
    records.push({ startLine: recordStartLine, endLine, cells: row });
    row = [];
    field = "";
    fieldStart = true;
    hasContent = false;
  };

  for (let i = 0; i < input.length; i += 1) {
    const ch = input[i]!;
    if (inQuotes) {
      if (ch === '"') {
        if (input[i + 1] === '"') {
          field += '"';
          i += 1;
        } else {
          inQuotes = false;
        }
      } else {
        if (ch === "\r") {
          field += "\n";
          if (input[i + 1] === "\n") i += 1;
          line += 1;
        } else if (ch === "\n") {
          field += "\n";
          line += 1;
        } else {
          field += ch;
        }
      }
      continue;
    }

    if (!hasContent && row.length === 0) recordStartLine = line;

    if (fieldStart && ch === '"') {
      inQuotes = true;
      fieldStart = false;
      hasContent = true;
    } else if (ch === delimiter) {
      row.push(field);
      field = "";
      fieldStart = true;
      hasContent = true;
    } else if (ch === "\r" || ch === "\n") {
      const recordEndLine = line;
      if (ch === "\r" && input[i + 1] === "\n") i += 1;
      line += 1;
      if (hasContent || row.length > 0) {
        pushRecord(recordEndLine);
      }
    } else {
      field += ch;
      fieldStart = false;
      hasContent = true;
    }
  }

  if (hasContent || row.length > 0) {
    pushRecord(line);
  }

  const columnCount = records.reduce((max, rec) => Math.max(max, rec.cells.length), 0);
  const [header = null, ...rows] = records;
  return { delimiter, formatLabel, header, rows, columnCount };
}
