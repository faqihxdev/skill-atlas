import { ChevronRight } from "lucide-react";
import { useState, type ReactNode } from "react";
import { useDelayedTrue } from "../hooks/useDelayedTrue.ts";
import { useStructuredData } from "../hooks/useStructuredData.ts";
import { plural } from "../utils/format.ts";
import { DUR_BASE } from "../utils/motion.ts";
import { structuredFormatLabel, type StructuredFormat } from "../utils/structuredData.ts";
import { Button } from "./Button.tsx";
import { CodeView } from "./CodeView.tsx";

const PAGE_SIZE = 200;
const SHORT_CHIP_LIMIT = 8;
const SHORT_CHIP_CHARS = 140;

function isScalar(value: unknown): boolean {
  return value === null || typeof value !== "object";
}

function isShortScalarArray(value: readonly unknown[]): boolean {
  if (value.length === 0 || value.length > SHORT_CHIP_LIMIT) return false;
  let chars = 0;
  for (const item of value) {
    if (!isScalar(item)) return false;
    chars += String(item).length;
    if (chars > SHORT_CHIP_CHARS) return false;
  }
  return true;
}

function hasNestedBranches(value: unknown, depth = 0): boolean {
  if (typeof value !== "object" || value === null) return false;
  if (Array.isArray(value)) {
    if (value.length === 0 || isShortScalarArray(value)) return false;
    return depth > 0 || value.some((item) => typeof item === "object" && item !== null);
  }
  const entries = Object.values(value);
  if (entries.length === 0) return false;
  return depth > 0 || entries.some((item) => typeof item === "object" && item !== null);
}

function containerBadge(value: unknown): string {
  if (Array.isArray(value)) return `[${value.length}]`;
  if (typeof value === "object" && value !== null) return `{${Object.keys(value).length}}`;
  return "";
}

function ScalarValue({ value }: { value: unknown }) {
  if (value === null || value === undefined) {
    return <span className="font-mono text-[0.8125rem] text-(--syn-comment)">null</span>;
  }
  if (typeof value === "boolean") {
    return <span className="font-mono text-[0.8125rem] text-(--syn-keyword)">{String(value)}</span>;
  }
  if (typeof value === "number" || typeof value === "bigint") {
    return <span className="font-mono text-[0.8125rem] text-(--syn-number)">{String(value)}</span>;
  }
  const text = String(value);
  if (text === "") {
    return <span className="font-mono text-[0.8125rem] text-(--syn-comment)">&quot;&quot;</span>;
  }
  if (text.includes("\n")) {
    return (
      <span className="block font-mono text-[0.8125rem] leading-[1.5] whitespace-pre-wrap [overflow-wrap:anywhere] text-(--syn-string)">
        {text}
      </span>
    );
  }
  return (
    <span className="text-[0.875rem] leading-normal [overflow-wrap:anywhere] text-ink">{text}</span>
  );
}

interface TreeControl {
  /** Override all branches open (`"open"`) or closed (`"closed"`), bumped via `epoch`. */
  override: { mode: "open" | "closed"; epoch: number } | null;
}

function Branch({
  label,
  value,
  depth,
  control,
}: {
  label: string;
  value: unknown;
  depth: number;
  control: TreeControl;
}) {
  const defaultOpen = depth < 2;
  const [local, setLocal] = useState<{ open: boolean; epoch: number }>({
    open: defaultOpen,
    epoch: 0,
  });
  const epoch = control.override?.epoch ?? 0;
  const open =
    control.override !== null && local.epoch < epoch
      ? control.override.mode === "open"
      : local.open;

  if (isScalar(value)) {
    return (
      <div className="flex min-w-0 flex-col gap-0.5 py-1.5">
        <span className="font-mono text-[0.75rem] leading-[1.4] [overflow-wrap:anywhere] text-ink-muted">
          {label}
        </span>
        <div className="min-w-0">
          <ScalarValue value={value} />
        </div>
      </div>
    );
  }

  if (Array.isArray(value)) {
    if (value.length === 0) {
      return (
        <div className="flex min-w-0 items-baseline gap-2 py-1.5">
          <span className="font-mono text-[0.75rem] text-ink-muted">{label}</span>
          <span className="font-mono text-[0.78125rem] text-ink-muted">[]</span>
        </div>
      );
    }
    if (isShortScalarArray(value)) {
      return (
        <div className="flex min-w-0 flex-col gap-1 py-1.5">
          <span className="font-mono text-[0.75rem] leading-[1.4] [overflow-wrap:anywhere] text-ink-muted">
            {label}
          </span>
          <ul className="flex flex-wrap gap-1">
            {value.map((item, at) => (
              <li
                // eslint-disable-next-line react/no-array-index-key -- array elements are positional
                key={at}
                className="rounded-[4px] border border-edge bg-surface-elevated px-1.5 font-mono text-[0.78125rem] text-ink"
              >
                {item === null || item === undefined ? "null" : item === "" ? '""' : String(item)}
              </li>
            ))}
          </ul>
        </div>
      );
    }
  } else if (typeof value === "object" && value !== null && Object.keys(value).length === 0) {
    return (
      <div className="flex min-w-0 items-baseline gap-2 py-1.5">
        <span className="font-mono text-[0.75rem] text-ink-muted">{label}</span>
        <span className="font-mono text-[0.78125rem] text-ink-muted">{"{}"}</span>
      </div>
    );
  }

  return (
    <div className="py-1">
      <button
        type="button"
        aria-expanded={open}
        onClick={() => setLocal({ open: !open, epoch })}
        className="pressable -mx-1.5 flex min-h-[min(1.75rem,36px)] w-[calc(100%+0.75rem)] items-center gap-1.5 rounded-md px-1.5 py-0.5 text-left hover:bg-surface-elevated touch:min-h-[44px]"
      >
        <ChevronRight
          size={13}
          aria-hidden
          className={`shrink-0 text-ink-muted transition-transform duration-(--dur-base) ease-out-soft ${open ? "rotate-90" : ""}`}
        />
        <span className="min-w-0 font-mono text-[0.78125rem] font-medium [overflow-wrap:anywhere] text-ink-primary">
          {label}
        </span>
        <span className="shrink-0 font-mono text-[0.71875rem] text-ink-muted">
          {containerBadge(value)}
        </span>
      </button>
      {open ? (
        <div className="mt-0.5 ml-2 border-l border-edge pl-3">
          <ContainerChildren value={value} depth={depth + 1} control={control} />
        </div>
      ) : null}
    </div>
  );
}

function ContainerChildren({
  value,
  depth,
  control,
}: {
  value: unknown;
  depth: number;
  control: TreeControl;
}) {
  const [limit, setLimit] = useState(PAGE_SIZE);

  if (Array.isArray(value)) {
    const shown = value.slice(0, limit);
    return (
      <div className="divide-y divide-hairline">
        {shown.map((item, at) => (
          // eslint-disable-next-line react/no-array-index-key -- array elements are positional
          <Branch key={at} label={`#${at + 1}`} value={item} depth={depth} control={control} />
        ))}
        {value.length > limit ? (
          <div className="pt-2">
            <Button variant="ghost" onClick={() => setLimit((n) => n + PAGE_SIZE)}>
              Show {Math.min(PAGE_SIZE, value.length - limit)} more ({value.length - limit}{" "}
              remaining)
            </Button>
          </div>
        ) : null}
      </div>
    );
  }

  if (typeof value === "object" && value !== null) {
    const entries = Object.entries(value);
    const shown = entries.slice(0, limit);
    return (
      <div className="divide-y divide-hairline">
        {shown.map(([key, child]) => (
          <Branch key={key} label={key} value={child} depth={depth} control={control} />
        ))}
        {entries.length > limit ? (
          <div className="pt-2">
            <Button variant="ghost" onClick={() => setLimit((n) => n + PAGE_SIZE)}>
              Show {Math.min(PAGE_SIZE, entries.length - limit)} more ({entries.length - limit}{" "}
              remaining)
            </Button>
          </div>
        ) : null}
      </div>
    );
  }

  return <ScalarValue value={value} />;
}

function topSummary(value: unknown, format: StructuredFormat): string {
  if (Array.isArray(value)) {
    return format === "jsonl" ? plural(value.length, "record") : plural(value.length, "item");
  }
  if (typeof value === "object" && value !== null) {
    return plural(Object.keys(value).length, "key");
  }
  return "1 value";
}

/**
 * Renders JSON, JSONL, YAML and TOML files as a collapsible structured tree matching the reader's
 * frontmatter card, falling back cleanly to highlighted source without quoting parser error lines.
 */
export function DataFileView({
  text,
  filePath,
  format,
  findingNote,
}: {
  text: string;
  filePath: string;
  format: StructuredFormat;
  findingNote?: ReactNode;
}) {
  const result = useStructuredData(text, format);
  const showPending = useDelayedTrue(result === "loading", DUR_BASE);
  const [override, setOverride] = useState<{ mode: "open" | "closed"; epoch: number } | null>(null);
  const label = structuredFormatLabel(format);

  if (result === "loading") {
    return showPending ? (
      <p className="text-[0.875rem] text-ink-muted" role="status">
        Parsing {label}…
      </p>
    ) : (
      <div className="min-h-32" aria-busy="true" />
    );
  }

  if (!result.ok) {
    if (result.reason === "empty") {
      return (
        <div data-data-view="empty">
          {findingNote ? <div className="mb-3">{findingNote}</div> : null}
          <p className="text-[0.875rem] text-ink-muted">This {label} file is empty.</p>
        </div>
      );
    }
    const notice =
      result.reason === "too-large"
        ? `${label} file is large. Showing source.`
        : `Could not parse ${label}. Showing source.`;
    return (
      <div data-data-view="fallback">
        {findingNote ? <div className="mb-3">{findingNote}</div> : null}
        <p
          role="status"
          className="mb-3 rounded-lg border border-hairline bg-surface px-3 py-2 text-[0.8125rem] text-ink-secondary"
        >
          {notice}
        </p>
        <CodeView text={text} filePath={filePath} markLine={null} />
      </div>
    );
  }

  const nested = hasNestedBranches(result.value);
  const control: TreeControl = { override };

  return (
    <div data-data-view="tree">
      {findingNote ? <div className="mb-3">{findingNote}</div> : null}
      <div className="mb-2.5 flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-x-2 text-[0.78125rem] text-ink-muted">
          <span className="font-mono font-medium text-ink-secondary">{label}</span>
          <span aria-hidden>·</span>
          <span>{topSummary(result.value, format)}</span>
        </div>
        {nested ? (
          <div className="flex items-center gap-1">
            <Button
              variant="ghost"
              className="px-2 text-[0.75rem]"
              onClick={() =>
                setOverride((prev) => ({ mode: "open", epoch: (prev?.epoch ?? 0) + 1 }))
              }
            >
              Expand all
            </Button>
            <Button
              variant="ghost"
              className="px-2 text-[0.75rem]"
              onClick={() =>
                setOverride((prev) => ({ mode: "closed", epoch: (prev?.epoch ?? 0) + 1 }))
              }
            >
              Collapse all
            </Button>
          </div>
        ) : null}
      </div>

      <div
        role="region"
        aria-label={`${label} data`}
        className="rounded-lg border border-hairline bg-surface px-3.5 py-2"
      >
        {isScalar(result.value) ? (
          <div className="py-1">
            <ScalarValue value={result.value} />
          </div>
        ) : Array.isArray(result.value) && result.value.length === 0 ? (
          <span className="font-mono text-[0.8125rem] text-ink-muted">[]</span>
        ) : !Array.isArray(result.value) &&
          typeof result.value === "object" &&
          result.value !== null &&
          Object.keys(result.value).length === 0 ? (
          <span className="font-mono text-[0.8125rem] text-ink-muted">{"{}"}</span>
        ) : (
          <ContainerChildren value={result.value} depth={0} control={control} />
        )}
      </div>
    </div>
  );
}
