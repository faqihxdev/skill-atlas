import { ArrowLeft, X } from "lucide-react";
import { useRef, useState, type ReactNode } from "react";
import {
  hasFiles,
  type AtlasFile,
  type AtlasNode,
  type DocNode,
  type SkillNode,
} from "../../../shared/atlas.ts";
import {
  findHeadingLine,
  listHeadings,
  type MarkdownHeading,
} from "../../../shared/markdownHeadings.ts";
import { useFileQuery } from "../../shared/api/queries.ts";
import { useDelayedTrue } from "../../shared/hooks/useDelayedTrue.ts";
import { useFrontmatterFields } from "../../shared/hooks/useFrontmatterFields.ts";
import { useOnChange } from "../../shared/hooks/useOnChange.ts";
import { matchingInspectorScroll, useUi } from "../../shared/state/ui.ts";
import { Button, IconButton } from "../../shared/ui/Button.tsx";
import { CodeView } from "../../shared/ui/CodeView.tsx";
import { CopyIconButton } from "../../shared/ui/CopyButton.tsx";
import { DataFileView } from "../../shared/ui/DataFileView.tsx";
import { fadeInOnMount, Markdown } from "../../shared/ui/Markdown.tsx";
import { NodeIcon } from "../../shared/ui/Marks.tsx";
import { Segmented } from "../../shared/ui/Segmented.tsx";
import { SvgFileView } from "../../shared/ui/SvgFileView.tsx";
import { TableFileView } from "../../shared/ui/TableFileView.tsx";
import type { AtlasIndex } from "../../shared/utils/atlasIndex.ts";
import {
  fileRenderFormat,
  hasRenderedView,
  isMarkdownFile,
  splitFilePath,
} from "../../shared/utils/files.ts";
import { structuredFormatForPath } from "../../shared/utils/structuredData.ts";
import { closeDetails, focusFirstSoon, focusInspector } from "../../shared/utils/focus.ts";
import { formatBytes } from "../../shared/utils/format.ts";
import {
  resolveMarkdownLine,
  splitFrontmatter,
  type FrontmatterFields,
  type SplitMarkdown,
} from "../../shared/utils/markdownLines.ts";
import { DUR_BASE } from "../../shared/utils/motion.ts";
import { resolveFileHref, resolvePathTarget } from "../../shared/utils/pathTargets.ts";
import { looseWhenTall } from "../../shared/utils/sticky.ts";
import { FileSwitcher } from "./FileSwitcher.tsx";
import { SectionOutline } from "./SectionOutline.tsx";

type FileNode = SkillNode | DocNode;

/**
 * How long a load may run before the panel says so, so a quick read never flashes a pending state.
 * A wait, not motion: it borrows the hover step, as the search palette's "Searching" note does.
 */
const LOADING_DELAY_MS = DUR_BASE;

/** Positions the panel scroll once a loaded file mounts, keeping Back or tab-switch scroll intact. */
function positionReaderScroll(element: HTMLDivElement | null): void {
  if (!element) return;
  const aside = element.closest("aside");
  if (!aside) return;
  const ui = useUi.getState();
  const pending = ui.restoreScroll;
  if (pending !== null) {
    aside.scrollTop = pending.top;
    // Defer past React StrictMode's synchronous double-attach so both passes stay idempotent.
    queueMicrotask(() => useUi.getState().clearRestoreScroll(pending.nonce));
    return;
  }
  const saved = matchingInspectorScroll(ui);
  if (saved !== null) {
    aside.scrollTop = saved;
    return;
  }
  if (ui.openFile?.line == null && !ui.openFile?.section) {
    aside.scrollTop = 0;
  }
}

/** A freshly loaded file lands at its place in the panel and fades in where the last one stood. */
function mountReader(element: HTMLDivElement | null): void {
  positionReaderScroll(element);
  fadeInOnMount(element);
}

type FileQuery = ReturnType<typeof useFileQuery>;
type FileText = NonNullable<FileQuery["data"]>;

interface ParsedFileMarkdown {
  headings?: MarkdownHeading[];
  split?: SplitMarkdown;
}

const parsedMarkdownCache = new WeakMap<FileText, ParsedFileMarkdown>();

function parsedEntry(data: FileText): ParsedFileMarkdown {
  let entry = parsedMarkdownCache.get(data);
  if (!entry) {
    entry = {};
    parsedMarkdownCache.set(data, entry);
  }
  return entry;
}

function cachedHeadings(data: FileText): MarkdownHeading[] {
  const entry = parsedEntry(data);
  if (entry.headings === undefined) entry.headings = listHeadings(data.text);
  return entry.headings;
}

function cachedSplit(data: FileText): SplitMarkdown {
  const entry = parsedEntry(data);
  if (entry.split === undefined) entry.split = splitFrontmatter(data.text);
  return entry.split;
}

/**
 * One settled view: the node, file, text, mode and marked place the reader, the file rail and the
 * copy-path action all show together, so the path on screen always names the text below it.
 */
interface ReaderView {
  key: string;
  node: FileNode;
  file: AtlasFile;
  data: FileText;
  line: number | null;
  section: string | null;
  lineNonce: number;
  focusTarget: boolean;
  searchTerms: readonly string[];
  source: boolean;
  /** What its frontmatter card lists: nothing without a card, null when the YAML cannot be read. */
  fields: FrontmatterFields | null;
}

export interface ReaderState {
  content: FileQuery;
  view: ReaderView | null;
  /** True while the last view stays on screen for another file or node that is still loading. */
  switching: boolean;
  /** True while the wanted text waits for the parser its frontmatter needs. */
  parsing: boolean;
}

/** The frontmatter shown as fields: none for a line opened inside it, which shows the block itself. */
function cardFrontmatter(text: string, line: number | null): string {
  const split = splitFrontmatter(text);
  return resolveMarkdownLine(split, line).kind === "frontmatter" ? "" : (split.frontmatter ?? "");
}

/**
 * Reads the wanted file and keeps the last settled view on screen until the next one has its own
 * text and frontmatter fields, across file and card switches alike. A binary file or a failed read
 * with nothing to show drops it, so a stale view never stands in for them.
 */
export function useReaderView({
  node,
  file,
  line,
  section,
  focusTarget = true,
  searchTerms,
  lineNonce,
  source,
  enabled,
}: {
  node: AtlasNode;
  file: AtlasFile | null;
  line: number | null;
  section: string | null;
  focusTarget?: boolean;
  searchTerms: readonly string[];
  lineNonce: number;
  source: boolean;
  enabled: boolean;
}): ReaderState {
  const fileNode = hasFiles(node) ? node : null;
  const readable = fileNode !== null && file !== null && file.lines !== null;
  const content = useFileQuery(node.id, file?.path ?? "", enabled && readable);
  const data = content.isPlaceholderData ? undefined : content.data;
  const hasCard = enabled && file?.kind === "skill" && !source;
  const fields = useFrontmatterFields(hasCard && data ? cardFrontmatter(data.text, line) : "");
  const [shown, setShown] = useState<ReaderView | null>(null);
  const key =
    file === null
      ? ""
      : `${node.id}:${file.path}:${source ? "src" : "md"}:${line ?? ""}:${section ?? ""}:${lineNonce}`;
  let view = shown;
  if (
    enabled &&
    readable &&
    data !== undefined &&
    fields !== "loading" &&
    (shown?.key !== key || shown.data !== data || shown.node !== fileNode || shown.file !== file)
  ) {
    view = {
      key,
      node: fileNode,
      file,
      data,
      line,
      section,
      lineNonce,
      focusTarget,
      searchTerms,
      source,
      fields,
    };
  } else if (!enabled || !readable || (content.isError && content.data === undefined)) {
    view = null;
  }
  if (view !== shown) setShown(view);
  return {
    content,
    view,
    switching: view !== null && file !== null && view.key !== key,
    parsing: fields === "loading",
  };
}

/** Jumps to a line of the file on screen, from where Back returns to the place being read. */
function jumpToLine(view: ReaderView, line: number, focusHref?: string): void {
  const place = {
    nodeId: view.node.id,
    path: view.file.path,
    tab: "read",
    ...(view.source ? { source: true } : {}),
  } as const;
  useUi.getState().followLink(
    {
      ...place,
      line: view.line,
      section: view.section,
      terms: [...view.searchTerms],
      scrollTop: document.querySelector("aside")?.scrollTop ?? 0,
      label: view.file.path,
      ...(focusHref ? { focusHref } : {}),
    },
    { ...place, line, reveal: false },
  );
}

const FILE_MODES = [
  { value: "rendered", label: "Rendered" },
  { value: "source", label: "Source" },
] as const;

/** A shorter file is quicker to scroll than to pick a section of. */
const MIN_SECTIONS = 3;

/**
 * The outline, copy and view controls of the file on screen. In a narrow panel an outline takes
 * the copy button's place, since the Details tab copies the path too.
 */
export function FileControls({
  file,
  view,
  source,
  onSourceChange,
}: {
  file: AtlasFile;
  view: ReaderView | null;
  source: boolean;
  onSourceChange: (source: boolean) => void;
}) {
  const markdown = isMarkdownFile(file.path) && file.lines !== null;
  const renderable = hasRenderedView(file.path) && file.lines !== null;
  const headings = markdown && view ? cachedHeadings(view.data) : [];
  const outlined = headings.length >= MIN_SECTIONS;
  return (
    <>
      {view && outlined ? (
        <SectionOutline
          key={file.path}
          headings={headings}
          onJump={(line) => jumpToLine(view, line)}
        />
      ) : null}
      <span
        className={
          outlined
            ? "contents @min-[21rem]:@max-[28rem]:hidden touch:@min-[21rem]:@max-[30rem]:hidden"
            : "contents"
        }
      >
        <CopyIconButton getText={() => file.abs} label="Copy file path" />
      </span>
      {renderable ? (
        <Segmented
          label="Show the file as"
          options={FILE_MODES}
          value={source ? "source" : "rendered"}
          onChange={(mode) => onSourceChange(mode === "source")}
        />
      ) : null}
    </>
  );
}

function Reader({
  index,
  node,
  file,
  reader,
  stale,
  onOpenSource,
  findingNote,
}: {
  index: AtlasIndex;
  node: FileNode;
  file: AtlasFile;
  reader: ReaderState;
  /** The text on screen is the last view's, kept while the next one is still opening. */
  stale: boolean;
  onOpenSource: () => void;
  findingNote?: ReactNode;
}) {
  const followLink = useUi((state) => state.followLink);
  const restoreScroll = useUi((state) => state.restoreScroll);
  const readerRootRef = useRef<HTMLDivElement | null>(null);
  const { content, view, switching, parsing } = reader;
  const fileKey = `${node.id}:${file.path}`;
  const [retryingKey, setRetryingKey] = useState<string | null>(null);
  const retrying = retryingKey === fileKey;
  const busy = content.isFetching || retrying;
  const showPending = useDelayedTrue(
    file.lines !== null && view === null && (content.isPending || content.isFetching || parsing),
    LOADING_DELAY_MS,
  );

  // Restore saved scroll on same-file Back navigation when the reader container stays mounted.
  useOnChange(restoreScroll, (pending) => {
    if (!pending) return;
    positionReaderScroll(readerRootRef.current);
  });

  const retryFile = () => {
    if (busy) return;
    setRetryingKey(fileKey);
    void content
      .refetch()
      .then((result) => {
        if (!result.isError) {
          focusFirstSoon(['[aria-current="location"]', "[data-reader-root]", "#inspector-title"]);
        } else {
          const active = document.activeElement;
          if (active === null || active === document.body || active === document.documentElement) {
            focusFirstSoon(["[data-file-retry]"]);
          }
        }
      })
      .finally(() => setRetryingKey((current) => (current === fileKey ? null : current)));
  };

  if (file.lines === null) {
    return (
      <div className="px-5 py-4">
        {findingNote ? <div className="mb-3">{findingNote}</div> : null}
        <p className="text-[0.875rem] text-ink-muted">
          This file is binary or too large to show ({formatBytes(file.bytes)}).
        </p>
      </div>
    );
  }
  if ((content.isError || retrying) && !content.data) {
    return (
      <div className="flex flex-wrap items-center gap-3 px-5 py-4" role="alert">
        <p className="text-[0.875rem] text-ink-secondary">
          The file did not load. It may have moved, or the server may be down.
        </p>
        <Button data-file-retry aria-disabled={busy} onClick={retryFile}>
          {busy ? "Trying again…" : "Try again"}
        </Button>
      </div>
    );
  }
  if (view === null) {
    return showPending ? (
      <p className="px-5 py-4 text-[0.875rem] text-ink-muted" role="status">
        Reading the file…
      </p>
    ) : (
      <div className="min-h-64" aria-busy="true" />
    );
  }

  const renderFormat = view.source ? null : fileRenderFormat(view.file.path);
  const docKey = `${view.node.id}:${view.file.path}:${view.source ? "src" : (renderFormat ?? "md")}`;
  const preSplit = renderFormat === "markdown" ? cachedSplit(view.data) : undefined;

  return (
    <div
      key={docKey}
      ref={(element) => {
        readerRootRef.current = element;
        mountReader(element);
      }}
      data-reader-root
      tabIndex={-1}
      aria-busy={switching ? "true" : undefined}
      className={`outline-none transition-opacity duration-(--dur-base) ease-out-soft ${stale ? "opacity-60" : ""} ${view.source ? "px-3 pt-2.5 pb-14" : "px-5 pt-3 pb-16 @min-[38rem]:px-7"}`}
    >
      {!switching && (content.isError || retrying) ? (
        <div
          role="alert"
          data-file-stale-alert
          className="mb-3 flex flex-wrap items-center justify-between gap-2 rounded-lg border border-edge bg-surface px-3 py-2 text-[0.8125rem]"
        >
          <span className="min-w-0 text-ink-secondary">
            Showing the last loaded copy. Refresh failed.
          </span>
          <Button data-file-retry aria-disabled={busy} onClick={retryFile}>
            {busy ? "Trying again…" : "Try again"}
          </Button>
        </div>
      ) : null}
      {view.source ? (
        <CodeView
          text={view.data.text}
          filePath={view.file.path}
          markLine={
            view.line ?? (view.section ? findHeadingLine(view.data.text, view.section) : null)
          }
          lineNonce={view.lineNonce}
          focusTarget={view.focusTarget}
          searchTerms={view.searchTerms}
          findingNote={findingNote}
        />
      ) : renderFormat === "table" ? (
        <TableFileView
          text={view.data.text}
          filePath={view.file.path}
          markLine={view.line}
          lineNonce={view.lineNonce}
          focusTarget={view.focusTarget}
          searchTerms={view.searchTerms}
          findingNote={findingNote}
        />
      ) : renderFormat === "data" ? (
        <DataFileView
          text={view.data.text}
          filePath={view.file.path}
          format={structuredFormatForPath(view.file.path) ?? "json"}
          findingNote={findingNote}
        />
      ) : renderFormat === "svg" ? (
        <SvgFileView text={view.data.text} filePath={view.file.path} findingNote={findingNote} />
      ) : (
        <Markdown
          text={view.data.text}
          markLine={view.line}
          markSection={view.section}
          lineNonce={view.lineNonce}
          focusTarget={view.focusTarget}
          searchTerms={view.searchTerms}
          onOpenSource={onOpenSource}
          frontmatterFields={view.fields}
          {...(preSplit !== undefined ? { preSplit } : {})}
          findingNote={findingNote}
          onJumpLine={(targetLine, href) => jumpToLine(view, targetLine, href)}
          resolveLink={(href) => {
            const target = resolveFileHref(index, href, view.file);
            if (!target) return null;
            return {
              ...(target.nodeId !== view.node.id ? { previewNodeId: target.nodeId } : {}),
              open: () => {
                const aside = document.querySelector<HTMLElement>("aside");
                const from = view.node;
                const backLabel =
                  target.nodeId === from.id
                    ? view.file.path
                    : from.kind === "doc"
                      ? from.name
                      : `${from.name} / ${view.file.path}`;
                followLink(
                  {
                    nodeId: from.id,
                    path: view.file.path,
                    line: view.line,
                    section: view.section,
                    terms: [...view.searchTerms],
                    tab: "read",
                    scrollTop: aside?.scrollTop ?? 0,
                    label: backLabel,
                    focusHref: href,
                  },
                  {
                    nodeId: target.nodeId,
                    path: target.path,
                    line: target.line,
                    section: target.section ?? null,
                    tab: "read",
                    reveal: target.nodeId !== from.id,
                  },
                );
                focusInspector();
              },
            };
          }}
          resolveCodePath={(codeText) => {
            const target = resolvePathTarget(index, codeText, view.file);
            if (!target) return null;
            return {
              ...(target.nodeId !== view.node.id ? { previewNodeId: target.nodeId } : {}),
              open: () => {
                const aside = document.querySelector<HTMLElement>("aside");
                const from = view.node;
                const backLabel =
                  target.nodeId === from.id
                    ? view.file.path
                    : from.kind === "doc"
                      ? from.name
                      : `${from.name} / ${view.file.path}`;
                followLink(
                  {
                    nodeId: from.id,
                    path: view.file.path,
                    line: view.line,
                    section: view.section,
                    terms: [...view.searchTerms],
                    tab: "read",
                    scrollTop: aside?.scrollTop ?? 0,
                    label: backLabel,
                    focusHref: codeText,
                  },
                  {
                    nodeId: target.nodeId,
                    path: target.path,
                    line: target.line,
                    section: target.section ?? null,
                    tab: "read",
                    reveal: target.nodeId !== from.id,
                  },
                );
                focusInspector();
              },
            };
          }}
        />
      )}
      {view.data.truncated ? (
        <p className="mt-4 text-[0.8125rem] text-ink-muted">Only the first megabyte is shown.</p>
      ) : null}
    </div>
  );
}

/** The file, or for another card its name, that is opening once a switch outlasts a glance. */
export function usePendingLabel(
  reader: ReaderState,
  node: AtlasNode,
  file: AtlasFile | null,
): string | null {
  const { view, switching } = reader;
  const visible = useDelayedTrue(switching, LOADING_DELAY_MS);
  if (!visible || view === null || file === null) return null;
  return view.node.id === node.id ? splitFilePath(file.path).name : node.name;
}

/**
 * Says what is opening, on a strip of its own along the foot of the sticky bar, so it never covers
 * the text or shares the bar's room with its controls. The strip folds shut on the last name it
 * showed, and the status region stays in the page so screen readers hear it open.
 */
export function PendingStatus({ label }: { label: string | null }) {
  const [shown, setShown] = useState(label);
  if (label !== null && label !== shown) setShown(label);
  return (
    <div role="status" data-pending-status>
      <div className="fold" data-open={label !== null}>
        <div className="fold-inner">
          <p className="border-t border-hairline px-5 py-[3px] text-[0.75rem] leading-snug wrap-break-word text-ink-muted">
            {shown === null ? "" : `Opening ${shown}…`}
          </p>
        </div>
      </div>
    </div>
  );
}

function FileRail({
  node,
  file,
  view,
  source,
  onSourceChange,
  headerHidden,
  pending,
}: {
  node: SkillNode;
  file: AtlasFile;
  view: ReaderView | null;
  source: boolean;
  onSourceChange: (source: boolean) => void;
  headerHidden: boolean;
  pending: string | null;
}) {
  const backEntry = useUi((state) => state.backStack.at(-1) ?? null);
  const goBack = useUi((state) => state.goBack);

  return (
    <div
      id="file-bar"
      data-sticky
      ref={looseWhenTall}
      className="sticky top-0 z-[15] border-b border-hairline bg-canvas data-[loose]:relative"
    >
      <div className="grid min-h-[2.1875rem] grid-cols-[minmax(0,1fr)_auto] items-center gap-x-1.5 gap-y-1 px-[12px] py-1 touch:py-0 @min-[21rem]:flex @min-[21rem]:flex-nowrap @min-[21rem]:gap-1">
        <div className="flex min-w-0 items-center gap-1 @min-[21rem]:flex-1">
          {headerHidden && backEntry ? (
            <IconButton
              label={`Back to ${backEntry.label}`}
              keys="Alt+←"
              side="bottom"
              size="sm"
              className="content-fade -ml-1.5 shrink-0"
              onClick={() => {
                goBack();
                focusInspector({ preserveScroll: true });
              }}
            >
              <ArrowLeft size={14} aria-hidden />
            </IconButton>
          ) : null}
          {headerHidden ? (
            <span
              data-sticky-item-name
              className={`content-fade hidden min-w-0 max-w-[14ch] shrink items-center gap-1 text-[0.78125rem] font-medium text-ink-secondary ${
                backEntry ? "@min-[22rem]:flex" : "@min-[20rem]:flex"
              }`}
              title={node.name}
            >
              <NodeIcon node={node} size={13} className="shrink-0" />
              <span className="truncate">{node.name}</span>
              <span aria-hidden className="text-mark">
                /
              </span>
            </span>
          ) : null}
          <FileSwitcher node={node} activeFile={file} compact={headerHidden} />
        </div>
        <div className="col-span-2 flex max-w-full flex-wrap items-center justify-end gap-0.5 justify-self-end @min-[21rem]:order-2 @min-[21rem]:ml-auto @min-[21rem]:shrink-0">
          <FileControls file={file} view={view} source={source} onSourceChange={onSourceChange} />
        </div>
        {headerHidden ? (
          <IconButton
            label="Close"
            keys="Esc"
            side="left"
            size="sm"
            className="content-fade col-start-2 row-start-1 @min-[21rem]:order-3"
            onClick={closeDetails}
          >
            <X size={15} aria-hidden />
          </IconButton>
        ) : null}
      </div>
      <PendingStatus label={pending} />
    </div>
  );
}

/** Whether the file view on screen belongs to a skill with more than one file, so it has a file rail. */
export function railNode(node: AtlasNode): SkillNode | null {
  return node.kind === "skill" && node.files.length > 1 ? node : null;
}

export function FilesTab({
  index,
  node,
  file,
  reader,
  pending,
  source,
  onSourceChange,
  headerHidden,
  findingNote,
}: {
  index: AtlasIndex;
  node: FileNode;
  file: AtlasFile;
  reader: ReaderState;
  /** What is opening, from `usePendingLabel`, once that takes long enough to say. */
  pending: string | null;
  source: boolean;
  onSourceChange: (source: boolean) => void;
  headerHidden: boolean;
  findingNote?: ReactNode;
}) {
  const { view, switching } = reader;
  // The rail names the file whose text is on screen, which is the one asked for once it loads.
  const shownFile = view?.file ?? file;
  const rail = railNode(view?.node ?? node);

  return (
    <div className="relative" aria-busy={switching ? "true" : undefined}>
      {rail ? (
        <FileRail
          node={rail}
          file={shownFile}
          view={view}
          source={view?.source ?? source}
          onSourceChange={onSourceChange}
          headerHidden={headerHidden}
          pending={pending}
        />
      ) : null}
      <Reader
        index={index}
        node={node}
        file={file}
        reader={reader}
        stale={pending !== null}
        onOpenSource={() => onSourceChange(true)}
        findingNote={findingNote}
      />
    </div>
  );
}
