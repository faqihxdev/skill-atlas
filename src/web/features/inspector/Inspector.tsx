import { Tabs } from "@base-ui/react/tabs";
import { ArrowLeft, Check, Copy, PanelLeftClose, PanelLeftOpen, X } from "lucide-react";
import { useId, useRef, useState } from "react";
import { hasFiles, type AtlasNode, type Finding } from "../../../shared/atlas.ts";
import { useScrolledPast } from "../../shared/hooks/useScrolledPast.ts";
import { useWindowWidth } from "../../shared/hooks/useWindowWidth.ts";
import { matchingInspectorScroll, useUi, type InspectorTab } from "../../shared/state/ui.ts";
import { IconButton } from "../../shared/ui/Button.tsx";
import { FindingCallout } from "../../shared/ui/FindingCallout.tsx";
import { FindingList } from "../../shared/ui/FindingRow.tsx";
import { Fold } from "../../shared/ui/Fold.tsx";
import { fadeInOnMount } from "../../shared/ui/Markdown.tsx";
import { NodeIcon } from "../../shared/ui/Marks.tsx";
import { trackHorizontalOverflow } from "../../shared/ui/ScrollBox.tsx";
import { Tip } from "../../shared/ui/Tip.tsx";
import type { AtlasIndex } from "../../shared/utils/atlasIndex.ts";
import { copyNodeForChat } from "../../shared/utils/clipboard.ts";
import { defaultFile, isMarkdownFile } from "../../shared/utils/files.ts";
import { closeDetails, focusInspector } from "../../shared/utils/focus.ts";
import { kindLabel, plural } from "../../shared/utils/format.ts";
import { canWidenPanel, isPanelWide } from "../../shared/utils/panelWidth.ts";
import { looseWhenTall } from "../../shared/utils/sticky.ts";
import {
  FileControls,
  FilesTab,
  PendingStatus,
  railNode,
  usePendingLabel,
  useReaderView,
} from "./FilesTab.tsx";
import { OverviewTab } from "./OverviewTab.tsx";

const CONFIRM_MS = 1600;
const EMPTY_TERMS: readonly string[] = [];

type NodeFindings = Record<"open" | "notes" | "dismissed", Finding[]>;

function findingsOf(index: AtlasIndex, node: AtlasNode): NodeFindings {
  const all = index.allFindings.get(node.id) ?? [];
  return {
    open: all.filter((finding) => !finding.dismissed && finding.severity !== "info"),
    notes: all.filter((finding) => !finding.dismissed && finding.severity === "info"),
    dismissed: all.filter((finding) => finding.dismissed),
  };
}

function tabsFor(read: boolean, findings: Pick<NodeFindings, "open" | "notes">): InspectorTab[] {
  return [
    ...(read ? (["read"] as const) : []),
    "details",
    ...(findings.open.length > 0 || findings.notes.length > 0 ? (["findings"] as const) : []),
  ];
}

const TAB_CLASS =
  "relative min-h-[min(2.125rem,40px)] shrink-0 px-0.5 py-[6px] leading-tight text-[0.84375rem] whitespace-nowrap text-ink-muted transition-colors hover:text-ink-primary data-[active]:text-ink-primary data-[active]:font-medium data-[active]:after:absolute data-[active]:after:inset-x-0 data-[active]:after:bottom-0 data-[active]:after:h-px data-[active]:after:bg-ink-primary @min-[20rem]:after:hidden focus-visible:outline-offset-[-2px] touch:min-h-[44px] touch:min-w-[44px]";

/** Resets or restores panel scroll when a card takes the panel; module scope keeps React from re-firing on re-renders. */
function resetInspectorScroll(element: HTMLElement | null): void {
  if (!element) return;
  const ui = useUi.getState();
  if (ui.restoreScroll !== null) return;
  const aside = element.closest("aside");
  if (!aside) return;
  const saved = matchingInspectorScroll(ui);
  if (saved !== null) {
    aside.scrollTop = saved;
    return;
  }
  if (ui.openFile?.line != null || ui.openFile?.section != null) return;
  aside.scrollTop = 0;
}

/** Restores saved scroll when Back or a mobile tab switch lands on a Details or Findings tab. */
function restoreNonReadScroll(element: HTMLElement | null): void {
  if (!element) return;
  const ui = useUi.getState();
  const aside = element.closest("aside");
  if (!aside) return;
  const pending = ui.restoreScroll;
  if (pending !== null) {
    aside.scrollTop = pending.top;
    queueMicrotask(() => useUi.getState().clearRestoreScroll(pending.nonce));
    return;
  }
  const saved = matchingInspectorScroll(ui);
  if (saved !== null) {
    aside.scrollTop = saved;
  }
}

/** A Details or Findings body fades in when its tab opens or another card takes the panel. */
function mountNonReadPanel(element: HTMLElement | null): void {
  restoreNonReadScroll(element);
  fadeInOnMount(element);
}

function CopyForChatAction({ index, node }: { index: AtlasIndex; node: AtlasNode }) {
  const [copied, setCopied] = useState(false);
  const timer = useRef<number | undefined>(undefined);
  const copy = () => {
    copyNodeForChat(index, node, () => {
      setCopied(true);
      window.clearTimeout(timer.current);
      timer.current = window.setTimeout(() => setCopied(false), CONFIRM_MS);
    });
  };

  return (
    <Tip label={copied ? "Copied for chat" : "Copy for chat"} keys="C" side="bottom">
      <button
        type="button"
        aria-label="Copy for chat"
        className="pressable inline-flex h-[min(1.75rem,36px)] min-w-[min(1.75rem,36px)] shrink-0 touch:h-[44px] touch:min-w-[44px] items-center justify-center gap-1.5 rounded-md px-1.5 text-[0.78125rem] font-medium whitespace-nowrap text-ink-secondary hover:bg-surface-elevated hover:text-ink-primary @min-[36rem]:px-2"
        onClick={copy}
      >
        {copied ? (
          <Check key="done" size={14} className="pop shrink-0" aria-hidden />
        ) : (
          <Copy key="idle" size={14} className="shrink-0" aria-hidden />
        )}
        <span className="hidden @min-[36rem]:inline-grid place-items-center">
          <span
            className={`col-start-1 row-start-1 transition-opacity duration-(--dur-base) ${copied ? "opacity-0" : "opacity-100"}`}
            aria-hidden={copied}
          >
            Copy for chat
          </span>
          <span
            className={`col-start-1 row-start-1 transition-opacity duration-(--dur-base) ${copied ? "opacity-100" : "opacity-0"}`}
            aria-hidden={!copied}
          >
            Copied
          </span>
        </span>
      </button>
    </Tip>
  );
}

export function Inspector({ index, node }: { index: AtlasIndex; node: AtlasNode }) {
  const tab = useUi((state) => state.tab);
  const setTab = useUi((state) => state.setTab);
  const openFile = useUi((state) => state.openFile);
  const openFileAt = useUi((state) => state.openFileAt);
  const openFindingId = useUi((state) => state.openFindingId);
  const openFindingNonce = useUi((state) => state.openFindingNonce);
  const backEntry = useUi((state) => state.backStack.at(-1) ?? null);
  const goBack = useUi((state) => state.goBack);
  const panelWidth = useUi((state) => state.panelWidthOverride ?? state.panelWidth);
  const togglePanelWide = useUi((state) => state.togglePanelWide);
  const showDismissed = useUi((state) => state.showDismissed);
  const setShowDismissed = useUi((state) => state.setShowDismissed);
  const windowWidth = useWindowWidth();

  const titleRowRef = useRef<HTMLDivElement | null>(null);
  const scrolledPastHeader = useScrolledPast(titleRowRef);
  const headerHidden = windowWidth >= 768 && scrolledPastHeader;

  // Keyed by node and path, because the panel stays mounted from one card to the next.
  const [modeOverride, setModeOverride] = useState<{
    key: string;
    source: boolean;
  } | null>(null);
  const dismissedId = useId();

  const fallbackFile = defaultFile(node);
  const activeFile =
    hasFiles(node) && node.files.length > 0
      ? ((openFile ? node.files.find((file) => file.path === openFile.path) : undefined) ??
        fallbackFile)
      : null;
  const wanted = findingsOf(index, node);
  const wantedTabs = tabsFor(activeFile !== null, wanted);
  // Dismissing the sole open finding hides Findings and moves the dismissed disclosure into Details.
  const active: InspectorTab = wantedTabs.includes(tab)
    ? tab
    : tab === "findings"
      ? "details"
      : (wantedTabs[0] ?? "details");

  const activeLine =
    openFile && activeFile && openFile.path === activeFile.path ? openFile.line : null;
  const activeSection =
    openFile && activeFile && openFile.path === activeFile.path ? openFile.section : null;
  const activeSourcePref =
    openFile && activeFile && openFile.path === activeFile.path ? (openFile.source ?? null) : null;
  const activeFocusTarget =
    openFile && activeFile && openFile.path === activeFile.path ? (openFile.focus ?? true) : true;
  const activeTerms =
    openFile && activeFile && openFile.path === activeFile.path ? openFile.terms : EMPTY_TERMS;
  const activeNonce =
    openFile && activeFile && openFile.path === activeFile.path ? openFile.nonce : 0;

  const fileKey = activeFile ? `${node.id}:${activeFile.path}:${activeNonce}` : null;
  const source = activeFile
    ? modeOverride !== null && modeOverride.key === fileKey
      ? modeOverride.source
      : (activeSourcePref ?? !isMarkdownFile(activeFile.path))
    : false;

  const reader = useReaderView({
    node,
    file: activeFile,
    line: activeLine,
    section: activeSection,
    focusTarget: activeFocusTarget,
    searchTerms: activeTerms,
    lineNonce: activeNonce,
    source,
    enabled: active === "read",
  });
  // On Read, the header, rail and copy actions stay bound to the file whose text is on screen
  // until the requested file settles, so title, copy targets and body never disagree mid-load.
  const readView = active === "read" ? reader.view : null;
  const shownNode = readView?.node ?? node;
  const shownFile = readView?.file ?? activeFile;
  const shownSource = readView?.source ?? source;
  const shownFileKey = shownFile ? `${shownNode.id}:${shownFile.path}:${activeNonce}` : fileKey;
  const setShownSource = (next: boolean) => {
    useUi.getState().clearInspectorScroll();
    if (shownFileKey !== null) setModeOverride({ key: shownFileKey, source: next });
  };
  // Until another card's text settles, the tab bar, its counts and every panel stay with the card
  // on screen, so the header never names one card over another card's findings.
  const { open, notes, dismissed } = shownNode === node ? wanted : findingsOf(index, shownNode);
  const showFindings = open.length > 0 || notes.length > 0;
  const available = shownNode === node ? wantedTabs : tabsFor(true, { open, notes });
  const showRead = available.includes("read");
  const findingsTip = [
    open.length > 0 ? plural(open.length, "error or warning", "errors or warnings") : null,
    notes.length > 0 ? plural(notes.length, "note") : null,
  ]
    .filter(Boolean)
    .join(", ");
  const pending = usePendingLabel(reader, node, activeFile);
  const multiFile = railNode(shownNode) !== null;
  const singleFileRead = active === "read" && shownFile !== null && !multiFile;

  const showWiden = canWidenPanel(windowWidth);
  const wide = isPanelWide(panelWidth, windowWidth);
  // On multi-file skills' Read tab the file rail is the single sticky bar; everywhere else the tab row is.
  const tabRowSticky = !(active === "read" && multiFile);

  const openFinding =
    openFindingId !== null
      ? (index.allFindings.get(shownNode.id)?.find((item) => item.id === openFindingId) ?? null)
      : null;
  const readFinding =
    active === "read" &&
    openFinding !== null &&
    (openFinding.file === null || openFinding.file === shownFile?.path)
      ? openFinding
      : null;
  const nonReadFinding =
    openFinding !== null && (available.length === 1 || active !== "read") ? openFinding : null;
  const findingInFindingsTab =
    active === "findings" &&
    openFinding !== null &&
    (open.some((item) => item.id === openFinding.id) ||
      notes.some((item) => item.id === openFinding.id) ||
      (showDismissed && dismissed.some((item) => item.id === openFinding.id)));

  const dismissedDisclosure =
    dismissed.length > 0 ? (
      <>
        <button
          type="button"
          data-dismissed-toggle
          className="pressable mt-2 min-h-8 rounded px-2.5 py-1.5 text-[0.8125rem] text-ink-muted hover:text-ink-primary touch:min-h-[44px]"
          aria-expanded={showDismissed}
          aria-controls={dismissedId}
          onClick={() => setShowDismissed(!showDismissed)}
        >
          {showDismissed ? "Hide" : "Show"} {plural(dismissed.length, "dismissed finding")}
        </button>
        <Fold open={showDismissed} id={dismissedId}>
          <FindingList
            label="Dismissed findings"
            index={index}
            findings={dismissed}
            scope={`node-dismissed:${shownNode.id}`}
            folded={!showDismissed}
            activeFindingId={findingInFindingsTab ? openFinding.id : null}
            activeFindingNonce={openFindingNonce}
          />
        </Fold>
      </>
    ) : null;

  const findingsPanel = showFindings ? (
    <div className="px-2.5 py-3 outline-none">
      {nonReadFinding && !findingInFindingsTab ? (
        <FindingCallout index={index} finding={nonReadFinding} className="mx-2.5 mb-3" />
      ) : null}
      {/* Focus steps from the last error or warning on to the notes after a dismissal. */}
      <div data-findings-list>
        {open.length > 0 ? (
          <FindingList
            label="Errors and warnings"
            index={index}
            findings={open}
            scope={`node:${shownNode.id}`}
            stops={false}
            activeFindingId={findingInFindingsTab ? openFinding.id : null}
            activeFindingNonce={openFindingNonce}
          />
        ) : null}
        {notes.length > 0 ? (
          <>
            <h3
              className={`${open.length > 0 ? "mt-4 " : ""}px-2.5 font-display text-[0.84375rem] font-semibold text-ink-primary`}
            >
              Notes <span className="font-normal text-ink-muted">{notes.length}</span>
            </h3>
            <FindingList
              label="Notes"
              index={index}
              findings={notes}
              scope={`node:${shownNode.id}`}
              stops={false}
              activeFindingId={findingInFindingsTab ? openFinding.id : null}
              activeFindingNonce={openFindingNonce}
            />
          </>
        ) : null}
      </div>
      {dismissedDisclosure}
    </div>
  ) : null;

  const dismissedInDetails =
    !showFindings && dismissedDisclosure ? (
      <div className="-mx-2.5 mt-6 border-t border-hairline pt-2">{dismissedDisclosure}</div>
    ) : null;

  return (
    <section aria-label={`${kindLabel(shownNode)} ${shownNode.name}`} className="@container">
      {/* Remounts when another card's view takes the panel, so it starts at its top then, and a
          held card keeps its scroll while the next one loads. */}
      <span key={shownNode.id} ref={resetInspectorScroll} hidden />
      <header className="shrink-0 pt-2 pr-3 pb-1 pl-5 max-md:hidden">
        <div className="grid grid-cols-[minmax(0,1fr)_auto] items-center gap-x-1.5 gap-y-1 @min-[280px]:flex @min-[280px]:flex-nowrap">
          <div ref={titleRowRef} className="flex min-w-0 items-center gap-1.5 @min-[280px]:flex-1">
            {backEntry ? (
              <IconButton
                label={`Back to ${backEntry.label}`}
                keys="Alt+←"
                side="bottom"
                size="sm"
                className="-ml-1.5 shrink-0"
                onClick={() => {
                  goBack();
                  focusInspector({ preserveScroll: true });
                }}
              >
                <ArrowLeft size={15} aria-hidden />
              </IconButton>
            ) : null}
            <NodeIcon node={shownNode} size={16} className="shrink-0" />
            <h2
              id="inspector-title"
              tabIndex={-1}
              title={shownNode.name}
              className="min-w-0 flex-1 truncate font-display text-[1.0625rem] leading-tight font-semibold tracking-tight text-ink-primary outline-none"
            >
              {shownNode.name}
            </h2>
          </div>
          <div className="col-span-2 flex max-w-full flex-wrap items-center justify-end gap-1 justify-self-end @min-[280px]:order-2 @min-[280px]:ml-auto @min-[280px]:shrink-0">
            <CopyForChatAction key={shownNode.id} index={index} node={shownNode} />
            {showWiden ? (
              <IconButton
                label={wide ? "Return panel to narrow width" : "Widen panel for reading"}
                side="bottom"
                size="sm"
                aria-pressed={wide}
                onClick={() => togglePanelWide(windowWidth)}
              >
                {wide ? (
                  <PanelLeftClose size={15} aria-hidden />
                ) : (
                  <PanelLeftOpen size={15} aria-hidden />
                )}
              </IconButton>
            ) : null}
          </div>
          <IconButton
            label="Close"
            keys="Esc"
            side="bottom"
            size="sm"
            className="col-start-2 row-start-1 @min-[280px]:order-3"
            onClick={closeDetails}
          >
            <X size={16} aria-hidden />
          </IconButton>
        </div>
      </header>

      {available.length === 1 ? (
        <div
          key={node.id}
          ref={mountNonReadPanel}
          className="border-t border-hairline px-5 py-4 max-md:border-t-0"
        >
          {nonReadFinding ? (
            <FindingCallout index={index} finding={nonReadFinding} className="mb-4" />
          ) : null}
          <OverviewTab index={index} node={node} />
          {dismissedInDetails}
        </div>
      ) : (
        <Tabs.Root
          data-inspector-tabs
          value={active}
          onValueChange={(value, details) => {
            // While another card loads, the tabs on screen are the held card's, so a tab picked
            // there keeps that card and its file rather than opening the next card's panel.
            if (shownNode !== node && shownFile) openFileAt(shownNode.id, shownFile.path);
            setTab(value as InspectorTab);
            // A new tab starts at its top, not wherever the last one was scrolled to.
            const root = (details.event?.target as HTMLElement | undefined)?.closest(
              "[data-inspector-tabs]",
            );
            const aside = root?.closest("aside");
            if (root && aside) {
              const natural =
                root.getBoundingClientRect().top -
                aside.getBoundingClientRect().top +
                aside.scrollTop;
              const nextTop = Math.min(aside.scrollTop, natural);
              aside.scrollTop = nextTop;
            }
          }}
        >
          <div
            data-sticky={tabRowSticky ? "" : undefined}
            ref={tabRowSticky ? looseWhenTall : undefined}
            className={`border-b border-hairline bg-canvas ${
              tabRowSticky ? "sticky top-0 z-[15] data-[loose]:static" : ""
            }`}
          >
            <div
              className={`items-center gap-x-[6px] ${
                singleFileRead
                  ? tabRowSticky && headerHidden
                    ? backEntry
                      ? "grid grid-cols-[minmax(0,1fr)_auto] gap-y-0 @min-[33rem]:flex @min-[33rem]:flex-nowrap @min-[33rem]:pr-[10px]"
                      : "grid grid-cols-[minmax(0,1fr)_auto] gap-y-0 @min-[31rem]:flex @min-[31rem]:flex-nowrap @min-[31rem]:pr-[10px]"
                    : backEntry
                      ? "grid grid-cols-[minmax(0,1fr)_auto] gap-y-0 @min-[27.5rem]:flex @min-[27.5rem]:flex-nowrap @min-[27.5rem]:pr-[10px]"
                      : "grid grid-cols-[minmax(0,1fr)_auto] gap-y-0 @min-[25rem]:flex @min-[25rem]:flex-nowrap @min-[25rem]:pr-[10px]"
                  : "flex flex-nowrap pr-[10px]"
              }`}
            >
              <div
                className={`flex min-w-0 items-center gap-[4px] ${
                  singleFileRead
                    ? tabRowSticky && headerHidden
                      ? backEntry
                        ? "@min-[33rem]:flex-1"
                        : "@min-[31rem]:flex-1"
                      : backEntry
                        ? "@min-[27.5rem]:flex-1"
                        : "@min-[25rem]:flex-1"
                    : "flex-1"
                }`}
              >
                {tabRowSticky && headerHidden && backEntry ? (
                  <span
                    className={
                      singleFileRead
                        ? "content-fade ml-[8px] hidden shrink-0 @min-[33rem]:inline-flex"
                        : "content-fade ml-[8px] inline-flex shrink-0"
                    }
                  >
                    <IconButton
                      label={`Back to ${backEntry.label}`}
                      keys="Alt+←"
                      side="bottom"
                      size="sm"
                      onClick={() => {
                        goBack();
                        focusInspector({ preserveScroll: true });
                      }}
                    >
                      <ArrowLeft size={14} aria-hidden />
                    </IconButton>
                  </span>
                ) : null}
                {tabRowSticky && headerHidden ? (
                  <span
                    data-sticky-item-name
                    title={shownNode.name}
                    className={`content-fade flex min-w-0 shrink items-center gap-1 text-[0.78125rem] font-medium text-ink-secondary ${
                      singleFileRead
                        ? "min-w-[3.25rem] max-w-[10ch] @min-[31rem]:max-w-[13ch] @min-[36rem]:max-w-[18ch]"
                        : "max-w-[16ch] @min-[30rem]:max-w-[22ch]"
                    } ${backEntry ? (singleFileRead ? "ml-[10px] @min-[33rem]:ml-[2px]" : "ml-[2px]") : singleFileRead ? "ml-[10px]" : "ml-[14px]"}`}
                  >
                    <NodeIcon node={shownNode} size={13} className="shrink-0" />
                    <span className="truncate">{shownNode.name}</span>
                    <span aria-hidden className="ml-0.5 h-3.5 w-px shrink-0 bg-hairline" />
                  </span>
                ) : null}
                <Tabs.List
                  aria-label="Item sections"
                  ref={trackHorizontalOverflow}
                  className={`scroll-fade-mask-x scroll-none relative flex min-w-0 flex-1 flex-wrap gap-y-0 overflow-visible @min-[20rem]:flex-nowrap @min-[20rem]:overflow-x-auto @min-[20rem]:overflow-y-hidden ${
                    singleFileRead
                      ? tabRowSticky && headerHidden
                        ? backEntry
                          ? "gap-x-[8px] pr-[8px] @min-[33rem]:pr-[4px]"
                          : "gap-x-[8px] pr-[8px] @min-[31rem]:pr-[4px]"
                        : backEntry
                          ? "gap-x-[8px] pr-[8px] @min-[27.5rem]:pr-[4px]"
                          : "gap-x-[8px] pr-[8px] @min-[25rem]:pr-[4px]"
                      : "gap-x-[14px] pr-[6px]"
                  } ${tabRowSticky && headerHidden ? "pl-[4px]" : "pl-[14px]"}`}
                >
                  {showRead ? (
                    <Tabs.Tab value="read" className={TAB_CLASS}>
                      Read
                    </Tabs.Tab>
                  ) : null}
                  <Tabs.Tab value="details" className={TAB_CLASS}>
                    Details
                  </Tabs.Tab>
                  {showFindings ? (
                    <Tabs.Tab
                      value="findings"
                      data-inspector-tab="findings"
                      className={TAB_CLASS}
                      title={findingsTip}
                    >
                      {open.length > 0 ? (
                        <>
                          Findings {open.length}
                          {notes.length > 0 ? (
                            <span className="ml-1 font-normal text-ink-muted">
                              +{notes.length}
                              <span className="sr-only">
                                {" "}
                                {notes.length === 1 ? "note" : "notes"}
                              </span>
                            </span>
                          ) : null}
                        </>
                      ) : (
                        <>Notes {notes.length}</>
                      )}
                    </Tabs.Tab>
                  ) : null}
                  <Tabs.Indicator className="absolute bottom-0 left-0 z-[1] hidden h-px w-(--active-tab-width) translate-x-(--active-tab-left) bg-ink-primary transition-[translate,width] duration-(--dur-mid) ease-out-soft @min-[20rem]:block" />
                </Tabs.List>
              </div>
              {singleFileRead ? (
                <div
                  className={`col-span-2 flex w-full max-w-full flex-wrap items-center justify-end gap-[2px] border-t border-hairline py-[4px] pr-[10px] pl-[12px] ${
                    tabRowSticky && headerHidden
                      ? backEntry
                        ? "@min-[33rem]:order-2 @min-[33rem]:ml-auto @min-[33rem]:w-auto @min-[33rem]:shrink-0 @min-[33rem]:border-t-0 @min-[33rem]:py-0 @min-[33rem]:pr-0 @min-[33rem]:pl-[4px]"
                        : "@min-[31rem]:order-2 @min-[31rem]:ml-auto @min-[31rem]:w-auto @min-[31rem]:shrink-0 @min-[31rem]:border-t-0 @min-[31rem]:py-0 @min-[31rem]:pr-0 @min-[31rem]:pl-[4px]"
                      : backEntry
                        ? "@min-[27.5rem]:order-2 @min-[27.5rem]:ml-auto @min-[27.5rem]:w-auto @min-[27.5rem]:shrink-0 @min-[27.5rem]:border-t-0 @min-[27.5rem]:py-0 @min-[27.5rem]:pr-0 @min-[27.5rem]:pl-[4px]"
                        : "@min-[25rem]:order-2 @min-[25rem]:ml-auto @min-[25rem]:w-auto @min-[25rem]:shrink-0 @min-[25rem]:border-t-0 @min-[25rem]:py-0 @min-[25rem]:pr-0 @min-[25rem]:pl-[4px]"
                  }`}
                >
                  {tabRowSticky && headerHidden && backEntry ? (
                    <span className="content-fade mr-auto inline-flex shrink-0 @min-[33rem]:hidden">
                      <IconButton
                        label={`Back to ${backEntry.label}`}
                        keys="Alt+←"
                        side="bottom"
                        size="sm"
                        onClick={() => {
                          goBack();
                          focusInspector({ preserveScroll: true });
                        }}
                      >
                        <ArrowLeft size={14} aria-hidden />
                      </IconButton>
                    </span>
                  ) : null}
                  <FileControls
                    file={shownFile}
                    view={readView}
                    source={shownSource}
                    onSourceChange={setShownSource}
                  />
                </div>
              ) : null}
              {tabRowSticky && headerHidden ? (
                <IconButton
                  label="Close"
                  keys="Esc"
                  side="left"
                  size="sm"
                  className={
                    singleFileRead
                      ? backEntry
                        ? "content-fade col-start-2 row-start-1 mr-[10px] @min-[33rem]:order-3 @min-[33rem]:mr-0"
                        : "content-fade col-start-2 row-start-1 mr-[10px] @min-[31rem]:order-3 @min-[31rem]:mr-0"
                      : "content-fade"
                  }
                  onClick={closeDetails}
                >
                  <X size={15} aria-hidden />
                </IconButton>
              ) : null}
            </div>
            {tabRowSticky ? <PendingStatus label={pending} /> : null}
          </div>

          <div>
            {showRead && activeFile !== null && hasFiles(node) ? (
              <Tabs.Panel value="read" tabIndex={-1} className="outline-none">
                <div ref={fadeInOnMount}>
                  <FilesTab
                    index={index}
                    node={node}
                    file={activeFile}
                    reader={reader}
                    pending={pending}
                    source={shownSource}
                    onSourceChange={setShownSource}
                    headerHidden={headerHidden}
                    findingNote={
                      readFinding ? <FindingCallout index={index} finding={readFinding} /> : null
                    }
                  />
                </div>
              </Tabs.Panel>
            ) : null}
            <Tabs.Panel value="details" tabIndex={-1} className="outline-none">
              <div key={node.id} ref={mountNonReadPanel} className="px-5 py-4">
                {nonReadFinding ? (
                  <FindingCallout index={index} finding={nonReadFinding} className="mb-4" />
                ) : null}
                <OverviewTab index={index} node={node} />
                {dismissedInDetails}
              </div>
            </Tabs.Panel>
            {showFindings ? (
              <Tabs.Panel value="findings" tabIndex={-1} className="outline-none">
                <div key={node.id} ref={mountNonReadPanel}>
                  {findingsPanel}
                </div>
              </Tabs.Panel>
            ) : null}
          </div>
        </Tabs.Root>
      )}
    </section>
  );
}
