import { Dialog } from "@base-ui/react/dialog";
import {
  ArrowLeft,
  Copy,
  Eye,
  FileCode,
  Filter,
  FolderGit2,
  Maximize,
  MessageSquare,
  Moon,
  RefreshCw,
  Search,
  Settings2,
  Sparkles,
  Sun,
  SunMoon,
  TriangleAlert,
  X,
} from "lucide-react";
import { memo, useCallback, useMemo, useRef, useState } from "react";
import {
  CHAT_MAX_LENGTH,
  hasFiles,
  SEARCH_MAX_LENGTH,
  SEARCH_MIN_LENGTH,
  type AtlasNode,
  type SearchHit,
  type Severity,
} from "../../../shared/atlas.ts";
import {
  fetchSearch,
  prefetchSearch,
  switchWorkspace,
  useRescanMutation,
  useSearchQuery,
} from "../../shared/api/queries.ts";
import { useWindowWidth } from "../../shared/hooks/useWindowWidth.ts";
import { chatToggleLabel, useChatAgent } from "../../shared/state/chatAgent.ts";
import { useChatStore } from "../../shared/state/chatStore.ts";
import { paletteOriginElement, useUi, type MapFocus, type Theme } from "../../shared/state/ui.ts";
import { Button } from "../../shared/ui/Button.tsx";
import { openFindingItem } from "../../shared/ui/FindingCallout.tsx";
import { FileText } from "../../shared/ui/mapIcons.tsx";
import { ScrollBox } from "../../shared/ui/ScrollBox.tsx";
import { Kbd } from "../../shared/ui/Tip.tsx";
import { GLOBAL_WORKSPACE, useWorkspace } from "../../shared/state/workspace.ts";
import { SETUP_REVIEW_PROMPT } from "../../shared/utils/agents.ts";
import { countProblems, type AtlasIndex } from "../../shared/utils/atlasIndex.ts";
import { copyNodeForChat, copySummaryForChat } from "../../shared/utils/clipboard.ts";
import { desktop } from "../../shared/utils/desktop.ts";
import {
  cardSelector,
  firstFocusable,
  focusInspector,
  INSPECTOR_TARGETS,
  rememberReturnFocus,
} from "../../shared/utils/focus.ts";
import { groupPath, kindLabel, plural, PROVIDER_LABEL } from "../../shared/utils/format.ts";
import {
  effectiveFilter,
  orderedSummaryFindings,
  sharedNameFolders,
  summaryFindings,
} from "../../shared/utils/ledger.ts";
import { DUR_BASE, DUR_MID, easeOutSoft, motionMs } from "../../shared/utils/motion.ts";
import { queryTerms } from "../../shared/utils/searchHighlight.ts";
import { optionDomId, PaletteRow, type Item, type Landing, type Rank } from "./PaletteRow.tsx";
import { nameTokens, wordMatchesWithTypo } from "./paletteSearch.ts";

/** `?` at the start hands off to Chat; the space after it is optional. */
const CHAT_PREFIX = /^\s*\?\s?/;

interface IndexedItem extends Item {
  labelLower: string;
  haystack: string;
  tokens: string[];
  /** Shown in the top quick block before Recent when nothing is typed. */
  quick?: boolean;
  /** Shown only when nothing is typed (e.g. single theme cycle row). */
  emptyOnly?: boolean;
  /** Shown only when typing a query (e.g. specific dark/light/system theme rows). */
  searchOnly?: boolean;
}

const MAX_RESULTS = 60;
const MAX_RECENT_SHOWN = 5;
const PAGE_JUMP = 6;
/** Few enough that the first results inside files stay on screen below them. */
const TOP_NAMES = 5;
/** Multi-word searches with zero matches offer Ask automatically; 5+ words also offer it below hits. */
const ASK_FALLBACK_WORDS = 2;
const ASK_SUGGEST_WORDS = 5;

/** How long the body keeps its height after a key, so a burst of typing resizes it once. */
const HOLD_MS = DUR_BASE;
/**
 * The height left for the body: the popup's own limit less its borders, the field row (as tall as
 * the field's class says) and the hints below.
 */
const ROOM =
  "calc(100dvh - max(calc(var(--desktop-titlebar-height, 0px) + 8px), min(10dvh, 80px)) - 19px - min(3.25rem, 56px) - var(--palette-foot, 0px))";
/** Hints hide when the window is shorter than this many lines of text, so results keep the room. */
const HINT_ROOM_REM = 34;
const HINT_ROOM_PX = 540;

const SEVERITY_WORD: Record<Severity, string> = {
  error: "Error",
  warning: "Warning",
  info: "Note",
};

const THEME_LABEL: Record<Theme, string> = {
  system: "System",
  dark: "Dark",
  light: "Light",
};

const NEXT_THEME: Record<Theme, Theme> = {
  system: "dark",
  dark: "light",
  light: "system",
};

type GroupId = Rank | 6 | 7 | 8 | 9;
const GROUP_NAME: Record<GroupId, string> = {
  0: "Skills",
  1: "Providers, files and servers",
  2: "Actions",
  3: "Files in skills",
  4: "Findings",
  5: "Inside files",
  6: "More by name",
  7: "Ask in Chat",
  8: "Quick",
  9: "Recent",
};

function plain(text: string): string {
  return text.replaceAll("`", "");
}

function normalizeQuery(text: string): string {
  return text.trim().replace(/\s+/g, " ");
}

function searchableQuery(normalized: string): string | null {
  return normalized.length >= SEARCH_MIN_LENGTH && normalized.length <= SEARCH_MAX_LENGTH
    ? normalized
    : null;
}

/** What the typed text asks for: a search by name and inside files, or a question for Chat. */
function readQuery(query: string) {
  const leadingQuestion = CHAT_PREFIX.test(query);
  const searchText = leadingQuestion ? "" : query;
  const normalized = normalizeQuery(searchText);
  return {
    leadingQuestion,
    searchText,
    normalized,
    contentTerm: searchableQuery(normalized),
    chatPrompt: leadingQuestion ? normalizeQuery(query.replace(CHAT_PREFIX, "")) : normalized,
  };
}

/** Where focus returns when the details panel that the palette opened is closed. */
function rememberOrigin(nodeId: string): void {
  rememberReturnFocus(cardSelector(nodeId));
}

function indexItem(
  item: Item,
  flags?: Pick<IndexedItem, "quick" | "emptyOnly" | "searchOnly">,
): IndexedItem {
  const labelLower = item.label.toLowerCase();
  const haystack = [labelLower, item.hint, item.keys ?? "", item.location ?? "", item.detail ?? ""]
    .join(" ")
    .toLowerCase();
  return { ...item, ...flags, labelLower, haystack, tokens: nameTokens(labelLower) };
}

/** What the actions on offer depend on, besides the atlas. */
interface Situation {
  triggerRescan: () => void;
  mapFocus: MapFocus | null;
  theme: Theme;
  chatOpen: boolean;
  chatMinimized: boolean;
  /** The card open in the details panel. */
  opened: AtlasNode | undefined;
  /** The place Back returns to. */
  backLabel: string | null;
  /** The agent Chat answers with, once known. */
  agent: string | null;
  /** The workspace the map shows. */
  workspace: string;
}

function buildItems(
  index: AtlasIndex,
  {
    triggerRescan,
    mapFocus,
    theme,
    chatOpen,
    chatMinimized,
    opened,
    backLabel,
    agent,
    workspace,
  }: Situation,
): IndexedItem[] {
  const ui = useUi.getState;
  const items: IndexedItem[] = [];
  const push = (item: Item, flags?: Pick<IndexedItem, "quick" | "emptyOnly" | "searchOnly">) =>
    items.push(indexItem(item, flags));

  const sharedFolders = sharedNameFolders(index.atlas.nodes, index.atlas);

  for (const node of index.atlas.nodes) {
    const folder = sharedFolders.get(node.id);
    const baseHint = (node.kind === "skill" ? groupPath(node) : null) ?? kindLabel(node);
    push({
      id: node.id,
      label: node.name,
      // A skill's group is shown and searched beside it: "Coding workflow / Build".
      hint: folder ? `${baseHint} · ${folder}` : baseHint,
      node,
      rank: node.kind === "skill" ? 0 : 1,
      landing: "details",
      run: () => {
        rememberOrigin(node.id);
        ui().select(node.id, { reveal: true });
      },
    });
    if (node.kind !== "skill") continue;
    for (const file of node.files) {
      if (file.kind === "data") continue;
      push({
        id: `${node.id}/${file.path}`,
        label: file.path,
        hint: folder ? `${node.name} · ${folder}` : node.name,
        icon: file.kind === "script" || file.kind === "agent" ? FileCode : FileText,
        rank: 3,
        landing: "details",
        run: () => {
          rememberOrigin(node.id);
          ui().select(node.id, { reveal: true });
          ui().openFileAt(node.id, file.path);
        },
      });
    }
  }

  for (const finding of summaryFindings(index.atlas)) {
    if (finding.dismissed) continue;
    const node = index.nodes.get(finding.nodeId);
    const folder = node ? sharedFolders.get(node.id) : undefined;
    const nodeLabel = node ? (folder ? `${node.name} (${folder})` : node.name) : "";
    push({
      id: `finding:${finding.id}`,
      label: finding.title,
      detail: plain(finding.detail),
      hint: `${SEVERITY_WORD[finding.severity]}, ${nodeLabel}`,
      severity: finding.severity,
      // A note's file is the node itself, so only its line adds anything.
      ...(finding.file
        ? {
            location:
              node?.kind === "doc"
                ? finding.line
                  ? `line ${finding.line}`
                  : ""
                : `${finding.file}${finding.line ? `:${finding.line}` : ""}`,
          }
        : {}),
      icon: TriangleAlert,
      rank: 4,
      landing: "details",
      run: () => {
        rememberOrigin(finding.nodeId);
        openFindingItem(index, finding);
      },
    });
  }

  if (index.atlas.configError) {
    const newer = index.atlas.configError.status === "unsupported";
    push({
      id: "action:review-config-error",
      label: newer ? "Review newer config.json warning" : "Review configuration error",
      detail: "Open Preferences to inspect, repair, or reset config.json",
      hint: "Preferences",
      severity: newer ? "warning" : "error",
      icon: TriangleAlert,
      rank: 4,
      landing: "preferences",
      run: () => {
        window.setTimeout(() => ui().openPreferences(), 0);
      },
    });
  }

  const providers = index.atlas.nodes.filter((node) => node.kind === "provider");
  const activeLens = mapFocus?.kind === "lens" ? mapFocus.provider : null;
  const problemsActive = mapFocus?.kind === "problems";
  const chatName = chatToggleLabel(agent);
  const chatLabel =
    chatOpen && !chatMinimized
      ? `Focus ${chatName}`
      : chatOpen && chatMinimized
        ? `Resume ${chatName}`
        : `Open ${chatName}`;
  const ThemeIcon = theme === "system" ? SunMoon : theme === "dark" ? Moon : Sun;

  const action = (
    id: string,
    label: string,
    more: Partial<Item>,
    run: () => void,
    flags?: Pick<IndexedItem, "quick" | "emptyOnly" | "searchOnly">,
  ) =>
    push(
      {
        id: `action:${id}`,
        label,
        hint: "",
        rank: 2,
        landing: "origin",
        ...more,
        run,
      },
      flags,
    );

  action(
    "chat",
    chatLabel,
    { icon: MessageSquare, keys: "Ctrl I", landing: "chat" },
    () => useChatStore.getState().openComposer(),
    { quick: true },
  );
  if (opened) {
    action(
      "copy",
      `Copy ${opened.name} for chat`,
      { icon: Copy, keys: "C" },
      () => copyNodeForChat(index, opened),
      { quick: true },
    );
  } else {
    const findings = summaryFindings(index.atlas);
    const filter = effectiveFilter(findings, ui().findingFilter);
    const shown = orderedSummaryFindings(index.nodes, findings, filter);
    if (shown.length > 0) {
      const noun =
        filter === "error"
          ? "error"
          : filter === "warning"
            ? "warning"
            : filter === "info"
              ? "note"
              : "finding";
      action(
        "copy",
        `Copy ${plural(shown.length, noun)} for chat`,
        { icon: Copy, keys: "C" },
        () => copySummaryForChat(index, shown, filter),
        { quick: true },
      );
    }
  }
  if (backLabel !== null) {
    action(
      "back",
      `Back to ${backLabel}`,
      { icon: ArrowLeft, keys: "Alt+←", landing: "back" },
      () => ui().goBack(),
      { quick: true },
    );
  }
  if (mapFocus !== null) {
    action(
      "clear-highlight",
      "Clear highlight",
      { icon: X, hint: "Highlight" },
      () => ui().clearMapFocus({ restorePrior: false }),
      { quick: true },
    );
  }
  if (countProblems(index) > 0 && !problemsActive) {
    action(
      "highlight-problems",
      "Highlight errors and warnings",
      { icon: Filter, hint: "Highlight" },
      () => ui().setProblemsFocus(true),
      { quick: true },
    );
  }
  action("fit", "Fit the whole map", { icon: Maximize, keys: "F" }, () => ui().requestFit(), {
    quick: true,
  });
  action(
    "theme-cycle",
    "Switch theme",
    { icon: ThemeIcon, hint: THEME_LABEL[theme] },
    () => ui().setTheme(NEXT_THEME[theme]),
    { quick: true, emptyOnly: true },
  );
  action("rescan", "Scan the folders again", { icon: RefreshCw, hint: "Data" }, triggerRescan);
  action(
    "preferences",
    "Preferences",
    { icon: Settings2, hint: "Settings", keys: "Ctrl ,", landing: "preferences" },
    // The palette hands focus off as it closes; Preferences then takes it.
    () => window.setTimeout(() => ui().openPreferences(), 0),
  );
  action(
    "connect-agents",
    "CLI & external agents",
    { icon: Settings2, hint: "Prompt · PATH · Skill", landing: "preferences" },
    () => window.setTimeout(() => ui().openPreferences("agent"), 0),
    { searchOnly: true },
  );
  action(
    "add-skill-folder",
    "Add a skill folder…",
    { icon: FolderGit2, hint: "Folders", landing: "preferences" },
    () => window.setTimeout(() => ui().openPreferences("looks"), 0),
    { searchOnly: true },
  );
  action(
    "chat-preferences",
    "Chat agent and model",
    { icon: MessageSquare, hint: "Preferences", landing: "preferences" },
    () => window.setTimeout(() => ui().openPreferences("chat"), 0),
    { searchOnly: true },
  );
  if (desktop) {
    action(
      "desktop-preferences",
      "Desktop, tray and start at login",
      { icon: Settings2, hint: "Desktop", landing: "preferences" },
      () => window.setTimeout(() => ui().openPreferences("desktop"), 0),
      { searchOnly: true },
    );
  }
  if (
    index.atlas.findings.some((finding) => finding.rule.startsWith("setup-") && !finding.dismissed)
  ) {
    action(
      "setup-agent",
      "Let an agent tune this setup",
      { icon: Sparkles, landing: "chat" },
      () => useChatStore.getState().send(SETUP_REVIEW_PROMPT, index),
      { quick: true },
    );
  }
  for (const item of index.atlas.workspaces ?? []) {
    if (!item.exists || item.id === workspace) continue;
    action(
      `workspace-${item.id}`,
      `Switch to ${item.name}`,
      { icon: FolderGit2, hint: "Workspace" },
      () => switchWorkspace(item.id),
      { searchOnly: true },
    );
  }
  if (workspace !== GLOBAL_WORKSPACE) {
    action(
      "workspace-global",
      "Switch to the global map",
      { icon: FolderGit2, hint: "Workspace" },
      () => switchWorkspace(GLOBAL_WORKSPACE),
      { searchOnly: true },
    );
  }
  action(
    "workspace-add",
    "Add a project…",
    { icon: FolderGit2, hint: "Workspace", landing: "preferences" },
    () => window.setTimeout(() => ui().openPreferences("workspaces"), 0),
    { searchOnly: true },
  );
  action(
    "theme-dark",
    "Use the dark theme",
    { icon: Moon, hint: "Theme" },
    () => ui().setTheme("dark"),
    {
      searchOnly: true,
    },
  );
  action(
    "theme-light",
    "Use the light theme",
    { icon: Sun, hint: "Theme" },
    () => ui().setTheme("light"),
    {
      searchOnly: true,
    },
  );
  action(
    "theme-system",
    "Follow the system theme",
    { icon: SunMoon, hint: "Theme" },
    () => ui().setTheme("system"),
    { searchOnly: true },
  );
  for (const node of providers) {
    if (activeLens === node.provider) continue;
    push(
      {
        id: `action:lens-${node.provider}`,
        label: `Show the map as ${PROVIDER_LABEL[node.provider]}`,
        hint: "Provider lens",
        provider: node.provider,
        rank: 2,
        landing: "origin",
        run: () => ui().setLensFocus(node.provider),
      },
      { searchOnly: true },
    );
  }
  if (activeLens !== null) {
    action(
      "lens-off",
      "Show the map for every provider",
      { icon: Eye, hint: "Provider lens" },
      () => ui().setLensFocus(null),
    );
  }
  return items;
}

function buildRecentItems(index: AtlasIndex, recentIds: readonly string[]): Item[] {
  const ui = useUi.getState;
  const sharedFolders = sharedNameFolders(index.atlas.nodes, index.atlas);
  const items: Item[] = [];
  for (const id of recentIds) {
    if (items.length >= MAX_RECENT_SHOWN) break;
    const node = index.nodes.get(id);
    if (!node) continue;
    const folder = sharedFolders.get(node.id);
    const baseHint = (node.kind === "skill" ? groupPath(node) : null) ?? kindLabel(node);
    items.push({
      id: `recent:${node.id}`,
      label: node.name,
      hint: folder ? `${baseHint} · ${folder}` : baseHint,
      node,
      rank: node.kind === "skill" ? 0 : 1,
      landing: "details",
      run: () => {
        rememberOrigin(node.id);
        ui().select(node.id, { reveal: true });
      },
    });
  }
  return items;
}

function buildContentItems(index: AtlasIndex, hits: SearchHit[], terms: readonly string[]): Item[] {
  const ui = useUi.getState;
  const sharedFolders = sharedNameFolders(index.atlas.nodes, index.atlas);
  return hits.map((hit) => {
    const node = index.nodes.get(hit.nodeId);
    const folder = sharedFolders.get(hit.nodeId);
    const file =
      node && hasFiles(node)
        ? node.files.find((candidate) => candidate.path === hit.path)
        : undefined;
    const isCode =
      file !== undefined &&
      (file.kind === "script" || file.kind === "agent" || file.kind === "data");
    const baseHint = hit.nodeKind === "doc" ? "File" : "Skill";
    return {
      id: `content:${hit.nodeId}/${hit.path}`,
      label: hit.nodeName,
      hint: folder ? `${baseHint} · ${folder}` : baseHint,
      location: hit.nodeKind === "doc" ? `line ${hit.line}` : `${hit.path}:${hit.line}`,
      snippet: hit.snippet,
      highlights: hit.highlights,
      terms,
      moreLines: hit.moreLines,
      icon: isCode ? FileCode : FileText,
      rank: 5,
      landing: "details",
      run: () => {
        rememberOrigin(hit.nodeId);
        ui().select(hit.nodeId, { reveal: true });
        ui().openFileAt(hit.nodeId, hit.path, hit.line, terms);
      },
    };
  });
}

interface Group {
  rank: GroupId;
  items: Item[];
}

function searchNames(
  items: IndexedItem[],
  query: string,
  recentItems: readonly Item[],
): { top: Group[]; more: Group[] } {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  if (words.length === 0) {
    const emptyActions = items.filter((item) => item.rank === 2 && !item.searchOnly);
    const quick = emptyActions.filter((item) => item.quick);
    const restActions = emptyActions.filter((item) => !item.quick);
    const skills = items.filter((item) => item.rank === 0);
    const others = items.filter((item) => item.rank === 1);
    return {
      top: [
        { rank: 8, items: quick },
        ...(recentItems.length > 0 ? [{ rank: 9 as const, items: [...recentItems] }] : []),
        { rank: 0, items: skills },
        { rank: 1, items: others },
        { rank: 2, items: restActions },
      ],
      more: [],
    };
  }
  const searchable = items.filter((item) => !item.emptyOnly);
  const whole = words.join(" ");
  const scored: { item: IndexedItem; score: number }[] = [];
  for (const item of searchable) {
    if (!words.every((word) => item.haystack.includes(word))) continue;
    const label = item.labelLower;
    const match = label === whole ? 0 : label.startsWith(whole) ? 1 : label.includes(whole) ? 2 : 3;
    scored.push({ item, score: match * 10 + item.rank });
  }
  if (scored.length === 0) {
    for (const item of searchable) {
      if (!words.every((word) => wordMatchesWithTypo(word, item.haystack, item.tokens))) continue;
      scored.push({ item, score: 40 + item.rank });
    }
  }
  scored.sort((x, y) => x.score - y.score || x.item.label.length - y.item.label.length);
  // Groups appear in the order of their best match.
  const groups = new Map<Rank, Item[]>();
  for (const { item } of scored.slice(0, TOP_NAMES)) {
    const existing = groups.get(item.rank);
    if (existing) existing.push(item);
    else groups.set(item.rank, [item]);
  }
  return {
    top: [...groups].map(([rank, list]) => ({ rank, items: list })),
    more: [{ rank: 6, items: scored.slice(TOP_NAMES, MAX_RESULTS).map(({ item }) => item) }],
  };
}

const PaletteGroup = memo(function PaletteGroup({
  group,
  selectedId,
  scrollOnSelect,
  snippetBudget,
  note,
  busy = false,
  onRun,
  onHover,
}: {
  group: Group;
  selectedId: string | null;
  scrollOnSelect: boolean;
  snippetBudget: number;
  note: string | null;
  busy?: boolean;
  onRun: (item: Item) => void;
  onHover: (id: string) => void;
}) {
  if (group.items.length === 0) return null;
  return (
    <div
      role="group"
      aria-labelledby={`palette-group-${group.rank}`}
      aria-busy={busy || undefined}
      className="pb-1"
    >
      <div
        id={`palette-group-${group.rank}`}
        className="flex flex-wrap items-baseline justify-between gap-x-2 px-3 pt-2 pb-1 text-[0.75rem] font-medium text-ink-muted"
      >
        <span>{GROUP_NAME[group.rank]}</span>
        {note ? <span className="font-normal">{note}</span> : null}
      </div>
      {group.items.map((item) => (
        <PaletteRow
          key={item.id}
          item={item}
          selected={item.id === selectedId}
          scrollOnSelect={item.id === selectedId && scrollOnSelect}
          snippetBudget={snippetBudget}
          onRun={onRun}
          onHover={onHover}
        />
      ))}
    </div>
  );
});

interface BodyParts {
  frame: HTMLElement;
  /** Clips the body while its height eases. */
  outer: HTMLElement;
  /** The body at its own height. `data-hold` keeps it from shrinking. */
  inner: HTMLElement;
  hints: HTMLElement;
  /** 1rem wide and as tall as the window. */
  probe: HTMLElement;
}

/**
 * Eases the body from the height on screen to its new one. The clip always holds a height in px,
 * so a render's new height never shows, even to a script, before the tween starts from the old
 * one. It also keeps the hints' height in
 * `--palette-foot` for `ROOM`, records the height a hold keeps in `--palette-settled`, and reports
 * when the window is too short for its text size to spare a row of hints.
 */
function followBody(
  { frame, outer, inner, hints, probe }: BodyParts,
  onCramped: (cramped: boolean) => void,
): () => void {
  let shown: number | null = null;
  let from = 0;
  let target = 0;
  let start = 0;
  let raf = 0;

  const tick = (now: number) => {
    const progress = Math.min(1, Math.max(0, (now - start) / DUR_MID));
    shown = from + (target - from) * easeOutSoft(progress);
    outer.style.height = `${shown}px`;
    raf = progress >= 1 ? 0 : requestAnimationFrame(tick);
  };

  const resize = (height: number) => {
    if (height === target && (raf !== 0 || height === shown)) return;
    const held = parseFloat(inner.style.getPropertyValue("--palette-settled")) || 0;
    const settled = inner.dataset["hold"] ? Math.max(held, height) : height;
    inner.style.setProperty("--palette-settled", `${settled}px`);
    if (shown === null || motionMs(DUR_MID) === 0 || Math.abs(height - shown) < 1) {
      cancelAnimationFrame(raf);
      raf = 0;
      outer.style.height = `${height}px`;
      shown = height;
      target = height;
      return;
    }
    from = shown;
    target = height;
    start = performance.now();
    outer.style.height = `${from}px`;
    if (raf === 0) raf = requestAnimationFrame(tick);
  };

  const observer = new ResizeObserver((entries) => {
    for (const entry of entries) {
      const size = entry.borderBoxSize[0];
      if (!size) continue;
      if (entry.target === probe) {
        onCramped(size.blockSize < Math.max(HINT_ROOM_PX, HINT_ROOM_REM * size.inlineSize));
        requestAnimationFrame(() => {
          inner
            .querySelector<HTMLElement>('[aria-selected="true"]')
            ?.scrollIntoView({ block: "nearest" });
        });
      } else if (entry.target === hints) {
        frame.style.setProperty("--palette-foot", `${size.blockSize}px`);
      } else {
        resize(size.blockSize);
      }
    }
  });
  observer.observe(probe);
  observer.observe(hints);
  observer.observe(inner);
  return () => {
    observer.disconnect();
    cancelAnimationFrame(raf);
  };
}

function PaletteBody({ index, close }: { index: AtlasIndex; close: (landing: Landing) => void }) {
  const [query, setQuery] = useState("");
  const [active, setActive] = useState<{ id: string | null; source: "keyboard" | "pointer" }>({
    id: null,
    source: "keyboard",
  });
  const [keepPrevious, setKeepPrevious] = useState(false);
  const inputRef = useRef<HTMLInputElement>(null);
  const resultsRef = useRef<HTMLDivElement>(null);
  const outerRef = useRef<HTMLDivElement>(null);
  const innerRef = useRef<HTMLDivElement>(null);
  const hintsRef = useRef<HTMLDivElement>(null);
  const probeRef = useRef<HTMLSpanElement>(null);
  const [cramped, setCramped] = useState(false);
  const [typing, setTyping] = useState(false);
  const [fallbackQuery, setFallbackQuery] = useState<string | null>(null);
  const typingTimer = useRef(0);
  // Children attach their refs before this one, so every part is there.
  const frameRef = useCallback((frame: HTMLDivElement | null) => {
    const outer = outerRef.current;
    const inner = innerRef.current;
    const hints = hintsRef.current;
    const probe = probeRef.current;
    if (!frame || !outer || !inner || !hints || !probe) return undefined;
    return followBody({ frame, outer, inner, hints, probe }, setCramped);
  }, []);
  const { mutate: triggerRescan } = useRescanMutation();
  const open = useUi((state) => state.paletteOpen);
  const mapFocus = useUi((state) => state.mapFocus);
  const theme = useUi((state) => state.theme);
  const chatOpen = useUi((state) => state.chatOpen);
  const chatMinimized = useUi((state) => state.chatMinimized);
  const selectedId = useUi((state) => state.selectedId);
  const recentIds = useUi((state) => state.recentIds);
  const backLabel = useUi((state) => state.backStack.at(-1)?.label ?? null);
  const agent = useChatAgent((state) => state.label);
  const workspace = useWorkspace((state) => state.active);
  const hasStoredChat = useChatStore(
    (state) =>
      state.messages.length > 0 || state.draft.trim().length > 0 || state.queuedText !== null,
  );
  const windowWidth = useWindowWidth();
  const rootFontPx =
    typeof document === "undefined"
      ? 16
      : Number.parseFloat(getComputedStyle(document.documentElement).fontSize) || 16;
  const fontScale = rootFontPx / 16;
  const chromePx = Math.round(64 + 28 * fontScale);
  const snippetWidthPx = Math.max(120, Math.min(640, windowWidth - 32) - chromePx);
  const snippetBudget = Math.max(24, Math.floor((snippetWidthPx / (7.6 * fontScale)) * 1.65));

  const offered = useMemo(
    () =>
      buildItems(index, {
        triggerRescan: () => triggerRescan(),
        mapFocus,
        theme,
        chatOpen,
        chatMinimized,
        opened: selectedId === null ? undefined : index.nodes.get(selectedId),
        backLabel,
        agent,
        workspace,
      }),
    [
      index,
      triggerRescan,
      mapFocus,
      theme,
      chatOpen,
      chatMinimized,
      selectedId,
      backLabel,
      agent,
      workspace,
    ],
  );
  const offeredRecent = useMemo(() => buildRecentItems(index, recentIds), [index, recentIds]);
  // An action often changes what is on offer, so the rows hold still while the palette fades out.
  const [items, setItems] = useState(offered);
  const [recentItems, setRecentItems] = useState(offeredRecent);
  if (open && items !== offered) setItems(offered);
  if (open && recentItems !== offeredRecent) setRecentItems(offeredRecent);
  const { leadingQuestion, searchText, normalized, contentTerm, chatPrompt } = useMemo(
    () => readQuery(query),
    [query],
  );
  const names = useMemo(
    () => searchNames(items, searchText, recentItems),
    [items, searchText, recentItems],
  );

  const contentTooShort = normalized.length > 0 && normalized.length < SEARCH_MIN_LENGTH;
  const contentTooLong = normalized.length > SEARCH_MAX_LENGTH;
  const contentQuery = useSearchQuery(contentTerm ?? "", keepPrevious);

  const contentHits = contentTerm !== null ? contentQuery.data?.hits : undefined;
  const contentTruncated = contentTerm !== null && (contentQuery.data?.truncated ?? false);
  const contentGroup = useMemo<Group | null>(() => {
    if (!contentHits || contentHits.length === 0) return null;
    return { rank: 5, items: buildContentItems(index, contentHits, queryTerms(contentTerm ?? "")) };
  }, [index, contentHits, contentTerm]);

  const contentError = contentTerm !== null && contentQuery.isError;
  const contentWaiting = contentTerm !== null && contentQuery.isPending;
  const contentStale = contentTerm !== null && contentQuery.isPlaceholderData;

  const launchChat = useCallback(
    (text: string) => {
      const cleaned = text.trim();
      close("chat");
      const { chatOpen, chatMinimized } = useUi.getState();
      const chat = useChatStore.getState();
      const replacedPrior =
        cleaned.length > 0 &&
        (!chatOpen || chatMinimized) &&
        (chat.messages.length > 0 ||
          chat.sessionId !== null ||
          chat.draft.trim().length > 0 ||
          chat.queuedText !== null);
      if (replacedPrior) {
        chat.clear({ undoLabel: "Started a new chat." });
      }
      if (cleaned.length > 0 && cleaned.length <= CHAT_MAX_LENGTH) {
        chat.send(cleaned, index, { keepUndo: replacedPrior, preserveDraft: true });
      } else {
        chat.openComposer(cleaned.length > 0 ? cleaned : undefined);
      }
    },
    [close, index],
  );

  const run = useCallback(
    (item: Item | undefined) => {
      if (!item) return;
      if (item.run() === false) return;
      const inDetails = item.landing === "details" || item.landing === "back";
      if (inDetails && window.innerWidth < 768) useChatStore.getState().dismiss();
      close(item.landing);
    },
    [close],
  );

  const hover = useCallback((id: string) => setActive({ id, source: "pointer" }), []);

  /** Opens the result once this query is answered, unless the owner typed on or closed the search. */
  const openWhenAnswered = useCallback(
    async (
      input: HTMLInputElement,
      term: string,
      preferredId: string | null,
      exactOnly: boolean,
    ) => {
      const typed = input.value;
      const answer = await fetchSearch(term).catch(() => null);
      if (!answer || input.value !== typed || !input.isConnected || !useUi.getState().paletteOpen) {
        return;
      }
      const freshItems = buildContentItems(index, answer.hits, queryTerms(term));
      const match = freshItems.find((item) => item.id === preferredId);
      const chosen = exactOnly ? match : (match ?? freshItems[0]);
      if (chosen) run(chosen);
      else input.focus({ preventScroll: true });
    },
    [index, run],
  );

  const choose = useCallback(
    (item: Item) => {
      if (item.rank === 5 && contentStale && contentTerm) {
        const input = inputRef.current;
        if (input) void openWhenAnswered(input, contentTerm, item.id, true);
        return;
      }
      run(item);
    },
    [contentStale, contentTerm, openWhenAnswered, run],
  );

  const lexicalGroups = leadingQuestion
    ? []
    : [...names.top, ...(contentGroup ? [contentGroup] : []), ...names.more];
  const lexicalCount = lexicalGroups.reduce((total, group) => total + group.items.length, 0);
  const wordCount = normalized === "" ? 0 : normalized.split(" ").length;
  const askEligible =
    leadingQuestion || (normalized.length >= 2 && normalized.length <= CHAT_MAX_LENGTH);
  const endsWithQuestion = !leadingQuestion && askEligible && normalized.endsWith("?");
  const searchSettled = !contentWaiting && !contentStale && !contentError;
  const searchUnsettled = contentWaiting || contentStale;
  const holding = !leadingQuestion && normalized !== "" && (typing || searchUnsettled);
  const fallbackWanted =
    !leadingQuestion && askEligible && lexicalCount === 0 && wordCount >= ASK_FALLBACK_WORDS;
  const normalizedLower = normalized.toLowerCase();
  const nextFallbackQuery = searchSettled
    ? fallbackWanted
      ? normalizedLower
      : null
    : !contentError &&
        fallbackWanted &&
        fallbackQuery !== null &&
        normalizedLower.includes(fallbackQuery)
      ? fallbackQuery
      : null;
  if (nextFallbackQuery !== fallbackQuery) setFallbackQuery(nextFallbackQuery);
  const fallbackHeld = nextFallbackQuery !== null;
  const askAtTop =
    leadingQuestion ||
    (askEligible &&
      (endsWithQuestion ||
        (lexicalCount === 0 &&
          ((fallbackWanted && (searchSettled || fallbackHeld)) || contentTooLong))));
  const askAtBottom =
    !leadingQuestion && askEligible && !askAtTop && wordCount >= ASK_SUGGEST_WORDS;
  const startsFreshChat = (!chatOpen || chatMinimized) && hasStoredChat;
  const askName = agent ? `Ask ${agent}` : "Ask in Chat";
  const askGroup: Group | null =
    askAtTop || askAtBottom
      ? {
          rank: 7,
          items: [
            {
              id: "ask:submit",
              label:
                chatPrompt.length > 0
                  ? `${askName}${startsFreshChat ? " (new chat)" : ""}: “${chatPrompt}”`
                  : `Open ${chatToggleLabel(agent)}`,
              hint: "",
              ...(askAtTop ? {} : { keys: "Shift+Enter" }),
              icon: MessageSquare,
              rank: 2,
              landing: "chat",
              run: () => {
                launchChat(chatPrompt);
                return false;
              },
            },
          ],
        }
      : null;

  const groups =
    askAtTop && askGroup
      ? [askGroup, ...lexicalGroups]
      : askAtBottom && askGroup
        ? [...lexicalGroups, askGroup]
        : lexicalGroups;
  const results = groups.flatMap((group) => group.items);

  const activeIndex = active.id !== null ? results.findIndex((item) => item.id === active.id) : -1;
  const resolvedIndex = activeIndex !== -1 ? activeIndex : results.length > 0 ? 0 : -1;
  const current = resolvedIndex !== -1 ? results[resolvedIndex] : undefined;
  const currentId = current?.id ?? null;

  return (
    <>
      <div className="@container shrink-0 border-b border-hairline px-[min(1rem,16px)]">
        <div className="flex items-center gap-x-[min(0.75rem,12px)]">
          <div className="flex min-w-0 flex-1 items-center gap-[min(0.75rem,12px)]">
            {leadingQuestion ? (
              <MessageSquare size={17} aria-hidden className="shrink-0 text-ink-primary" />
            ) : (
              <Search size={17} aria-hidden className="shrink-0 text-ink-muted" />
            )}
            <input
              ref={inputRef}
              data-palette-input
              // eslint-disable-next-line jsx-a11y/no-autofocus -- the palette opens on a key press, so focus belongs in its field
              autoFocus
              role="combobox"
              aria-expanded={results.length > 0}
              aria-controls="palette-results"
              aria-activedescendant={current ? optionDomId(current.id) : undefined}
              aria-label="Search skills, file contents, findings and actions"
              placeholder="Search skills, files and findings…"
              className="h-[min(3.25rem,56px)] w-full bg-transparent text-[1rem] text-ink-primary outline-none placeholder:text-ink-muted"
              value={query}
              onChange={(event) => {
                const next = event.target.value;
                if (CHAT_PREFIX.test(next)) {
                  prefetchSearch(searchableQuery(normalizeQuery(query)), null);
                  setQuery(next);
                  setActive({ id: null, source: "keyboard" });
                  setKeepPrevious(false);
                  return;
                }
                const prevRaw = searchableQuery(normalizeQuery(query));
                const nextRaw = searchableQuery(normalizeQuery(next));
                const prevTerm = prevRaw?.toLowerCase() ?? null;
                const nextTerm = nextRaw?.toLowerCase() ?? null;
                const refining =
                  prevTerm !== null &&
                  nextTerm !== null &&
                  (nextTerm.includes(prevTerm) || prevTerm.includes(nextTerm));
                prefetchSearch(prevRaw, nextRaw);
                if (resultsRef.current) resultsRef.current.scrollTop = 0;
                window.clearTimeout(typingTimer.current);
                typingTimer.current = window.setTimeout(() => setTyping(false), HOLD_MS);
                setTyping(true);
                setQuery(next);
                setActive({ id: null, source: "keyboard" });
                setKeepPrevious(
                  refining &&
                    !contentQuery.isError &&
                    (contentQuery.data !== undefined || keepPrevious),
                );
              }}
              onKeyDown={(event) => {
                if (event.key === "ArrowDown") {
                  event.preventDefault();
                  if (results.length > 0) {
                    const next =
                      results[Math.min(results.length - 1, Math.max(0, resolvedIndex) + 1)];
                    if (next) setActive({ id: next.id, source: "keyboard" });
                  }
                } else if (event.key === "ArrowUp") {
                  event.preventDefault();
                  if (results.length > 0) {
                    const next = results[Math.max(0, Math.max(0, resolvedIndex) - 1)];
                    if (next) setActive({ id: next.id, source: "keyboard" });
                  }
                } else if (event.key === "PageDown") {
                  event.preventDefault();
                  if (results.length > 0) {
                    const next =
                      results[Math.min(results.length - 1, Math.max(0, resolvedIndex) + PAGE_JUMP)];
                    if (next) setActive({ id: next.id, source: "keyboard" });
                  }
                } else if (event.key === "PageUp") {
                  event.preventDefault();
                  if (results.length > 0) {
                    const next = results[Math.max(0, Math.max(0, resolvedIndex) - PAGE_JUMP)];
                    if (next) setActive({ id: next.id, source: "keyboard" });
                  }
                } else if (event.key === "Enter" && event.shiftKey) {
                  event.preventDefault();
                  if (askEligible) launchChat(chatPrompt);
                } else if (event.key === "Enter") {
                  event.preventDefault();
                  // Content hits shown while a query is unanswered may belong to the previous one.
                  const unanswered = current ? current.rank === 5 && contentStale : contentWaiting;
                  if (!unanswered) run(current);
                  else if (contentTerm) {
                    void openWhenAnswered(event.currentTarget, contentTerm, active.id, false);
                  }
                }
              }}
            />
          </div>
        </div>
      </div>
      <div ref={frameRef} className="flex min-h-0 flex-col">
        <span
          ref={probeRef}
          aria-hidden
          className="pointer-events-none invisible fixed top-0 left-0 h-dvh w-[1rem]"
        />
        <div ref={outerRef} className="min-h-0 overflow-clip">
          <div
            ref={innerRef}
            data-hold={holding || undefined}
            className="flex flex-col"
            style={{
              maxHeight: ROOM,
              ...(holding ? { minHeight: `min(var(--palette-settled, 0px), ${ROOM})` } : {}),
            }}
          >
            {results.length === 0 ? (
              <ScrollBox fadeBg="surface" className="min-h-0 flex-1" viewportTabIndex={-1}>
                {contentError ? (
                  <div
                    className="flex flex-wrap items-center justify-center gap-3 px-4 py-7 text-center"
                    role="alert"
                  >
                    <p className="text-[0.875rem] text-ink-secondary">
                      Could not search inside files. The local server did not answer.
                    </p>
                    <Button
                      disabled={contentQuery.isFetching}
                      onClick={() => {
                        inputRef.current?.focus({ preventScroll: true });
                        void contentQuery.refetch();
                      }}
                    >
                      Try again
                    </Button>
                  </div>
                ) : searchUnsettled ? (
                  // Shown only if the answer takes longer than a key press, so quick searches never flash it.
                  <p
                    className="content-fade px-4 py-7 text-center text-[0.875rem] text-ink-muted"
                    style={{ animationDelay: `${DUR_BASE}ms` }}
                    role="status"
                  >
                    Searching inside files…
                  </p>
                ) : contentTooLong ? (
                  <p
                    className="content-fade px-4 py-7 text-center text-[0.875rem] text-ink-muted"
                    aria-live="polite"
                  >
                    Nothing matches by name. Shorten the search to {SEARCH_MAX_LENGTH} characters to
                    search inside files.
                  </p>
                ) : contentTooShort ? (
                  <p
                    className="content-fade px-4 py-7 text-center text-[0.875rem] [overflow-wrap:anywhere] text-ink-muted"
                    aria-live="polite"
                  >
                    Nothing matches “{normalized}”. Type at least {SEARCH_MIN_LENGTH} characters to
                    search inside files.
                  </p>
                ) : (
                  <p
                    className="content-fade px-4 py-7 text-center text-[0.875rem] [overflow-wrap:anywhere] text-ink-muted"
                    aria-live="polite"
                  >
                    Nothing matches “{normalized}”.
                  </p>
                )}
              </ScrollBox>
            ) : null}
            <ScrollBox
              fadeBg="surface"
              hidden={results.length === 0}
              className={`min-h-0 flex-1 ${cramped ? "" : "max-h-[min(52vh,440px)] [@media(max-height:540px)]:max-h-none"}`}
              viewportClassName="p-1.5"
              viewportRef={resultsRef}
              viewportTabIndex={-1}
              viewportRender={<div id="palette-results" role="listbox" aria-label="Results" />}
            >
              {groups.map((group) => {
                const ownsSelected =
                  currentId !== null && group.items.some((item) => item.id === currentId);
                return (
                  <PaletteGroup
                    key={group.rank}
                    group={group}
                    selectedId={ownsSelected ? currentId : null}
                    scrollOnSelect={ownsSelected && active.source === "keyboard"}
                    snippetBudget={snippetBudget}
                    busy={group.rank === 5 && contentStale}
                    note={
                      group.rank === 5 && contentStale
                        ? "Updating results…"
                        : group.rank === 5 && contentTruncated
                          ? `Top ${group.items.length} shown. Add a word to narrow`
                          : null
                    }
                    onRun={choose}
                    onHover={hover}
                  />
                );
              })}
            </ScrollBox>
            {results.length > 0 && contentError ? (
              <div
                className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-t border-hairline px-4 py-2 text-[0.8125rem]"
                role="alert"
              >
                <span className="text-ink-secondary">
                  Could not search inside files. The local server did not answer.
                </span>
                <Button
                  disabled={contentQuery.isFetching}
                  onClick={() => {
                    inputRef.current?.focus({ preventScroll: true });
                    void contentQuery.refetch();
                  }}
                >
                  Try again
                </Button>
              </div>
            ) : results.length > 0 && contentTooLong ? (
              <p
                className="shrink-0 border-t border-hairline px-4 py-2 text-[0.8125rem] text-ink-muted"
                aria-live="polite"
              >
                Shorten the search to {SEARCH_MAX_LENGTH} characters to search inside files.
              </p>
            ) : null}
          </div>
        </div>
        {/* Keys to hint at need a keyboard and room: phones and windows short for their text size
            give that room to the results instead. */}
        <div
          ref={hintsRef}
          className={`${cramped ? "hidden" : "flex"} shrink-0 flex-wrap items-center gap-x-4 gap-y-1 border-t border-hairline px-4 py-2 text-[0.78125rem] text-ink-muted max-sm:hidden [@media(max-height:540px)]:hidden`}
        >
          {results.length > 1 ? (
            <span className="flex items-center gap-1.5">
              <Kbd>↑</Kbd>
              <Kbd>↓</Kbd> move
            </span>
          ) : null}
          {results.length > 0 ? (
            <span className="flex items-center gap-1.5">
              <Kbd>Enter</Kbd> {current?.id === "ask:submit" ? "ask in chat" : "open"}
            </span>
          ) : null}
          <span className="flex items-center gap-1.5">
            <Kbd>Esc</Kbd> close
          </span>
          {leadingQuestion || current?.id === "ask:submit" ? null : askEligible ? (
            <span className="flex items-center gap-1.5">
              <Kbd>Shift+Enter</Kbd> ask in chat
            </span>
          ) : query.trim() !== "" ? (
            <span className="flex items-center gap-1.5">
              <Kbd>?</Kbd> {agent ? `ask ${agent}` : "ask in Chat"}
            </span>
          ) : null}
        </div>
      </div>
    </>
  );
}

export function CommandPalette({ index }: { index: AtlasIndex }) {
  const open = useUi((state) => state.paletteOpen);
  const setOpen = useUi((state) => state.setPaletteOpen);
  // Start each open with fresh state even if reopened before the close transition unmounts the portal.
  const [openState, setOpenState] = useState({ prev: open, session: 0 });
  if (open !== openState.prev) {
    setOpenState({ prev: open, session: open ? openState.session + 1 : openState.session });
  }
  const landingRef = useRef<Landing>("origin");
  const close = useCallback(
    (landing: Landing) => {
      landingRef.current = landing;
      setOpen(false);
    },
    [setOpen],
  );
  return (
    <Dialog.Root
      open={open}
      onOpenChange={(next) => {
        if (!next) landingRef.current = "origin";
        setOpen(next);
      }}
    >
      <Dialog.Portal>
        <Dialog.Backdrop className="overlay-backdrop fixed inset-x-0 top-[var(--desktop-titlebar-height,0px)] bottom-0 z-40" />
        <Dialog.Popup
          aria-label="Search"
          className="overlay-popup fixed top-[max(calc(var(--desktop-titlebar-height,0px)+8px),min(10dvh,80px))] left-1/2 z-50 flex max-h-[calc(100dvh-max(calc(var(--desktop-titlebar-height,0px)+8px),min(10dvh,80px))-16px)] w-[min(640px,calc(100vw-32px))] -translate-x-1/2 flex-col overflow-hidden rounded-xl border border-edge bg-surface shadow-dialog outline-none"
          finalFocus={() => {
            const landing = landingRef.current;
            landingRef.current = "origin";
            if (landing === "preferences") return false;
            if (landing === "chat") {
              return document.querySelector<HTMLElement>("[data-chat-input]") ?? false;
            }
            if (landing === "back") {
              focusInspector({ preserveScroll: true });
              return false;
            }
            if (landing === "details") {
              // The last file stays on screen, busy, until the next one loads, and its mark leaves with it.
              const marked = document.querySelector<HTMLElement>(
                '[data-reader-root]:not([aria-busy="true"]) [aria-current="location"]',
              );
              if (marked) {
                // Focus the marked block itself; Base UI would otherwise descend to a link or button inside it.
                queueMicrotask(() => {
                  if (marked.isConnected) marked.focus({ preventScroll: true });
                });
                return false;
              }
              const target = firstFocusable(INSPECTOR_TARGETS);
              // The code that draws the details is still on its way, so focus follows it in.
              if (!target) focusInspector();
              return target ?? false;
            }
            // With nothing focused before the palette, focus stays nowhere rather than on a card.
            const origin = paletteOriginElement();
            return origin && origin !== document.body ? origin : false;
          }}
        >
          <PaletteBody key={openState.session} index={index} close={close} />
        </Dialog.Popup>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
