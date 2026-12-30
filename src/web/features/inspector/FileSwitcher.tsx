import { Popover } from "@base-ui/react/popover";
import { Check, ChevronDown, Search } from "lucide-react";
import { useRef, useState, type KeyboardEvent } from "react";
import type { AtlasFile, SkillNode } from "../../../shared/atlas.ts";
import { prefetchFile } from "../../shared/api/queries.ts";
import { useUi } from "../../shared/state/ui.ts";
import { FileIcon } from "../../shared/ui/Marks.tsx";
import { ScrollBox } from "../../shared/ui/ScrollBox.tsx";
import { POPOVER_COLLISION_PADDING } from "../../shared/utils/desktop.ts";
import { splitFilePath } from "../../shared/utils/files.ts";
import { moveByArrowKeys } from "../../shared/utils/focus.ts";
import { formatBytes, plural } from "../../shared/utils/format.ts";

const FILTER_THRESHOLD = 8;

interface FileGroup {
  dir: string;
  files: AtlasFile[];
}

function groupByFolder(files: AtlasFile[]): FileGroup[] {
  const map = new Map<string, AtlasFile[]>();
  for (const file of files) {
    const { dir } = splitFilePath(file.path);
    const list = map.get(dir);
    if (list) list.push(file);
    else map.set(dir, [file]);
  }
  return [...map.entries()].map(([dir, list]) => ({ dir, files: list }));
}

function groupedFiles(files: AtlasFile[]): { groups: FileGroup[]; ordered: AtlasFile[] } {
  const groups = groupByFolder(files);
  return { groups, ordered: groups.flatMap((group) => group.files) };
}

function fileSizeLabel(file: AtlasFile): string {
  if (file.lines === null) return file.bytes > 0 ? formatBytes(file.bytes) : "";
  return file.lines > 0 ? plural(file.lines, "line") : "";
}

function FileSwitcherList({
  node,
  activeFile,
  close,
  inputRef,
  activeRowRef,
}: {
  node: SkillNode;
  activeFile: AtlasFile;
  close: () => void;
  inputRef: React.RefObject<HTMLInputElement | null>;
  activeRowRef: React.RefObject<HTMLButtonElement | null>;
}) {
  const openFileAt = useUi((state) => state.openFileAt);
  const listRef = useRef<HTMLDivElement | null>(null);
  const scrolledInitial = useRef(false);
  const searchable = node.files.length >= FILTER_THRESHOLD;
  const [query, setQuery] = useState("");
  const [highlightIndex, setHighlightIndex] = useState(() =>
    Math.max(
      0,
      groupedFiles(node.files).ordered.findIndex((file) => file.path === activeFile.path),
    ),
  );

  const words = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
  const filtered =
    words.length === 0
      ? node.files
      : node.files.filter((file) => {
          const hay = file.path.toLowerCase();
          return words.every((word) => hay.includes(word));
        });

  const { groups, ordered } = groupedFiles(filtered);
  const orderByPath = new Map(ordered.map((file, index) => [file.path, index]));
  const showGroupHeaders = groups.some((group) => group.dir !== "");
  const safeIndex = ordered.length === 0 ? -1 : Math.min(highlightIndex, ordered.length - 1);
  const highlighted = safeIndex >= 0 ? ordered[safeIndex] : undefined;

  const choose = (file: AtlasFile) => {
    openFileAt(node.id, file.path);
    close();
  };

  const scrollOptionIntoView = (index: number) => {
    const target = ordered[index];
    if (!target) return;
    listRef.current
      ?.querySelector<HTMLElement>(`[data-switcher-file="${CSS.escape(target.path)}"]`)
      ?.scrollIntoView({ block: "nearest" });
  };

  const onFilterKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (ordered.length === 0) return;
    let next = -1;
    if (event.key === "ArrowDown") next = (safeIndex + 1) % ordered.length;
    else if (event.key === "ArrowUp") next = (safeIndex - 1 + ordered.length) % ordered.length;
    else if (event.key === "Enter" && highlighted) {
      event.preventDefault();
      choose(highlighted);
      return;
    } else return;
    event.preventDefault();
    setHighlightIndex(next);
    scrollOptionIntoView(next);
  };

  const bindActiveRow = (element: HTMLButtonElement | null) => {
    activeRowRef.current = element;
    if (element && searchable && !scrolledInitial.current) {
      scrolledInitial.current = true;
      element.scrollIntoView({ block: "nearest" });
    }
  };

  return (
    <>
      {searchable ? (
        <div className="flex items-center gap-2 border-b border-hairline px-3">
          <Search size={14} aria-hidden className="shrink-0 text-ink-muted" />
          <input
            ref={inputRef}
            role="combobox"
            aria-expanded={ordered.length > 0}
            aria-controls="file-switcher-list"
            aria-activedescendant={safeIndex >= 0 ? `switcher-opt-${safeIndex}` : undefined}
            aria-label={`Filter ${node.files.length} files in ${node.name}`}
            placeholder={`Filter ${node.files.length} files…`}
            className="h-[min(2.25rem,44px)] w-full touch:h-[44px] bg-transparent text-[0.84375rem] text-ink-primary outline-none placeholder:text-ink-muted"
            value={query}
            onChange={(event) => {
              setQuery(event.target.value);
              setHighlightIndex(0);
              if (listRef.current) listRef.current.scrollTop = 0;
            }}
            onKeyDown={onFilterKeyDown}
          />
        </div>
      ) : null}
      <ScrollBox
        fadeBg="surface"
        className="min-h-0 flex-1"
        viewportClassName="p-1"
        viewportRef={listRef}
        viewportTabIndex={-1}
        viewportRender={
          <div
            id="file-switcher-list"
            role={searchable ? "listbox" : undefined}
            aria-label={`Files in ${node.name}`}
          />
        }
      >
        {ordered.length === 0 ? (
          <p
            className="px-3 py-5 text-center text-[0.8125rem] [overflow-wrap:anywhere] text-ink-muted"
            role="status"
          >
            No files match “{query.trim()}”.
          </p>
        ) : (
          groups.map((group) => (
            <div key={group.dir || "__root"} className="mb-1 last:mb-0">
              {showGroupHeaders && group.dir !== "" ? (
                <div className="flex items-center gap-1.5 px-2.5 pt-2 pb-1 font-mono text-[0.71875rem] text-ink-muted">
                  <span className="truncate">{group.dir}</span>
                  {group.files.length > 1 ? (
                    <span className="shrink-0 font-sans text-ink-muted tabular-nums">
                      ({group.files.length})
                    </span>
                  ) : null}
                </div>
              ) : null}
              {group.files.map((file) => {
                const { name } = splitFilePath(file.path);
                const current = file.path === activeFile.path;
                const flatIndex = orderByPath.get(file.path) ?? -1;
                const isHighlighted = searchable && flatIndex === safeIndex;
                const sizeText = fileSizeLabel(file);
                return (
                  <button
                    key={file.path}
                    id={`switcher-opt-${flatIndex}`}
                    ref={current ? bindActiveRow : undefined}
                    type="button"
                    tabIndex={searchable ? -1 : undefined}
                    role={searchable ? "option" : undefined}
                    aria-selected={searchable ? isHighlighted : undefined}
                    aria-current={current ? "true" : undefined}
                    data-switcher-file={file.path}
                    title={sizeText ? `${file.path} (${sizeText})` : file.path}
                    className={`pressable flex min-h-8 w-full items-center gap-2 rounded-md px-2.5 py-1 text-left focus-visible:outline-2 touch:min-h-[44px] focus-visible:outline-offset-[-2px] focus-visible:outline-ink-primary ${
                      isHighlighted
                        ? `bg-surface-elevated text-ink-primary shadow-[inset_0_0_0_1px_var(--color-control-edge)] ${current ? "font-medium" : ""}`
                        : current
                          ? searchable
                            ? "bg-surface-elevated/60 font-medium text-ink-primary hover:bg-surface-elevated"
                            : "bg-surface-elevated font-medium text-ink-primary shadow-[inset_0_0_0_1px_var(--color-control-edge)]"
                          : "text-ink hover:bg-surface-elevated hover:text-ink-primary focus-visible:bg-surface-elevated focus-visible:text-ink-primary"
                    }`}
                    onPointerEnter={() => {
                      if (searchable) setHighlightIndex(flatIndex);
                      if (file.lines !== null) prefetchFile(node.id, file.path);
                    }}
                    onFocus={() => {
                      if (file.lines !== null) prefetchFile(node.id, file.path);
                    }}
                    onKeyDown={(event) => {
                      if (!searchable) moveByArrowKeys(event, listRef.current);
                    }}
                    onClick={() => choose(file)}
                  >
                    <FileIcon file={file} size={13} className="shrink-0 text-ink-muted" />
                    <span className="min-w-0 flex-1 truncate font-mono text-[0.78125rem]">
                      {showGroupHeaders ? name : file.path}
                    </span>
                    {sizeText ? <span className="sr-only">, {sizeText}</span> : null}
                    <span className="flex w-3.5 shrink-0 justify-end text-ink-primary">
                      {current ? <Check size={13} aria-hidden /> : null}
                    </span>
                  </button>
                );
              })}
            </div>
          ))
        )}
      </ScrollBox>
    </>
  );
}

/** Compact file switcher for skills with more than one file. */
export function FileSwitcher({
  node,
  activeFile,
  compact = false,
}: {
  node: SkillNode;
  activeFile: AtlasFile;
  /** Hides the "files" label when the sticky rail also carries the skill name and Close. */
  compact?: boolean;
}) {
  const [open, setOpen] = useState(false);
  // Each open starts a fresh list, while a closing popup keeps its list until the fade ends.
  const [opened, setOpened] = useState(0);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const activeRowRef = useRef<HTMLButtonElement | null>(null);
  // The trigger dips as it opens, and a popup anchored to it is placed again on every frame.
  const anchor = useRef<HTMLSpanElement>(null);
  const searchable = node.files.length >= FILTER_THRESHOLD;
  const { dir, name } = splitFilePath(activeFile.path);
  const indexInSkill = Math.max(
    1,
    groupedFiles(node.files).ordered.findIndex((file) => file.path === activeFile.path) + 1,
  );

  return (
    <Popover.Root
      open={open}
      onOpenChange={(next) => {
        if (next) setOpened((count) => count + 1);
        setOpen(next);
      }}
    >
      {/* Padded like the trigger, so a tight row shrinks this as it would the trigger itself. */}
      <span ref={anchor} className="-ml-1.5 flex min-w-0 max-w-full px-1.5">
        <Popover.Trigger
          data-file-switcher
          title={activeFile.path}
          aria-label={`Switch file, currently ${activeFile.path}, file ${indexInSkill} of ${node.files.length}`}
          className="group pressable -mx-1.5 flex h-[min(1.75rem,36px)] min-w-0 items-center gap-1.5 rounded-md px-1.5 text-left hover:bg-surface-elevated touch:h-[44px] focus-visible:bg-surface-elevated aria-expanded:bg-surface-elevated"
        >
          <FileIcon file={activeFile} size={13} className="shrink-0 text-ink-muted" />
          <span className="flex min-w-0 flex-1 items-baseline font-mono text-[0.78125rem]">
            {dir ? <span className="min-w-0 shrink truncate text-ink-muted">{dir}</span> : null}
            <span className="max-w-full shrink-0 truncate font-medium text-ink-primary">
              {name}
            </span>
          </span>
          {compact ? null : (
            <span className="shrink-0 text-[0.75rem] text-ink-muted tabular-nums">
              {indexInSkill}/{node.files.length}
            </span>
          )}
          <ChevronDown
            size={13}
            aria-hidden
            className="shrink-0 text-ink-muted transition-transform duration-(--dur-base) ease-out-soft group-aria-expanded:rotate-180"
          />
        </Popover.Trigger>
      </span>
      <Popover.Portal>
        <Popover.Positioner
          anchor={anchor}
          sideOffset={6}
          align="start"
          collisionPadding={POPOVER_COLLISION_PADDING}
          className="z-50"
        >
          <Popover.Popup
            aria-label={`Files in ${node.name}`}
            initialFocus={searchable ? inputRef : activeRowRef}
            className="overlay-popup flex max-h-[min(26rem,var(--available-height))] w-[min(22rem,var(--available-width))] origin-(--transform-origin) flex-col overflow-hidden rounded-lg border border-edge bg-surface shadow-popover outline-none"
          >
            <FileSwitcherList
              key={opened}
              node={node}
              activeFile={activeFile}
              close={() => setOpen(false)}
              inputRef={inputRef}
              activeRowRef={activeRowRef}
            />
          </Popover.Popup>
        </Popover.Positioner>
      </Popover.Portal>
    </Popover.Root>
  );
}
