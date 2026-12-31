import {
  ArrowDown,
  ArrowUp,
  ChevronRight,
  Compass,
  Filter,
  Focus,
  FolderOpen,
  Layers,
  Maximize,
  MessageSquare,
  Minus,
  PanelRight,
  PictureInPicture2,
  RotateCcw,
  SlidersHorizontal,
  Square,
  SquarePen,
  X,
} from "lucide-react";
import {
  cloneElement,
  createContext,
  Fragment,
  isValidElement,
  memo,
  useCallback,
  useContext,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type KeyboardEvent,
  type PointerEvent,
  type ReactNode,
} from "react";
import ReactMarkdown, { defaultUrlTransform, type Components } from "react-markdown";
import { CHAT_MAX_LENGTH, hasFiles, type ChatAction } from "../../../shared/atlas.ts";
import { ATLAS_SCHEME, parseAtlasHref, type AtlasLink } from "../../../shared/atlasLinks.ts";
import { useElementResize } from "../../shared/hooks/useElementResize.ts";
import { useOnChange } from "../../shared/hooks/useOnChange.ts";
import { usePresence } from "../../shared/hooks/usePresence.ts";
import { usePreserveChatFocus } from "../../shared/hooks/usePreserveChatFocus.ts";
import { useSecondsSince } from "../../shared/hooks/useSecondsSince.ts";
import { useStickToBottom } from "../../shared/hooks/useStickToBottom.ts";
import {
  chatStreamingPhase,
  useChatStore,
  type ChatMessage,
} from "../../shared/state/chatStore.ts";
import { AGENT_SHORT_NAME, chatToggleLabel, useChatAgent } from "../../shared/state/chatAgent.ts";
import { useUi } from "../../shared/state/ui.ts";
import type { ChatLayout } from "../../shared/utils/chatLayout.ts";
import { CHAT_SETUP_PROMPT } from "../../shared/utils/chatPrompt.ts";
import { Button, IconButton } from "../../shared/ui/Button.tsx";
import { CodeBlock, CodeSpan, fencedCode } from "../../shared/ui/CodeBlock.tsx";
import { CopyIconButton } from "../../shared/ui/CopyButton.tsx";
import { Fold } from "../../shared/ui/Fold.tsx";
import { FileText } from "../../shared/ui/mapIcons.tsx";
import { NodeIcon, SeverityMark } from "../../shared/ui/Marks.tsx";
import { breakAfterSlashes } from "../../shared/ui/PathText.tsx";
import { ScrollBox } from "../../shared/ui/ScrollBox.tsx";
import { Tip } from "../../shared/ui/Tip.tsx";
import { useHasVisibleUndo } from "../../shared/ui/Toasts.tsx";
import type { AtlasIndex } from "../../shared/utils/atlasIndex.ts";
import { executeChatAction } from "../../shared/utils/chatActions.ts";
import { defaultFile } from "../../shared/utils/files.ts";
import { CHAT_TOGGLE, focusFirstSoon, focusSoon } from "../../shared/utils/focus.ts";
import { plural } from "../../shared/utils/format.ts";
import { previewHandlers } from "../../shared/utils/mapPreview.ts";
import { DUR_BASE, DUR_FAST, DUR_MID } from "../../shared/utils/motion.ts";
import { resolvePathTarget } from "../../shared/utils/pathTargets.ts";
import { remarkGfmParse } from "../../shared/utils/remarkGfmParse.ts";
import {
  splitMarkdownBlocks,
  streamingSafeMarkdown,
} from "../../shared/utils/streamingMarkdown.ts";
import {
  AgentNote,
  AgentPicker,
  NO_AGENT_REASON_ID,
  NoAgent,
  useAgentInfo,
} from "./AgentControls.tsx";
import { atlasLinkProps } from "./atlasLinkProps.ts";
import { ProposalCard } from "./ProposalCard.tsx";
import { starterPrompts } from "./starterPrompts.ts";
import { StepTrace } from "./StepTrace.tsx";

const InsideChatLink = createContext(false);
const REMARK_PLUGINS = [remarkGfmParse];

function chatHeading(Tag: "h3" | "h4" | "h5", level: string) {
  return function ChatHeading({ children }: { children?: ReactNode }) {
    return <Tag className={level}>{children}</Tag>;
  };
}

const CHAT_H3 = chatHeading("h3", "chat-h3");
const CHAT_H4 = chatHeading("h4", "chat-h4");
const CHAT_H5 = chatHeading("h5", "chat-h5");

interface UserSegment {
  kind: "quote" | "text";
  content: string;
}

/** Splits Markdown `>` quote blocks out of a sent user message so quotes render cleanly. */
function splitUserMessage(text: string): UserSegment[] {
  const lines = text.split(/\r?\n/);
  const segments: UserSegment[] = [];
  let quoteLines: string[] = [];
  let textLines: string[] = [];

  const flushQuote = () => {
    const content = quoteLines.join("\n").trim();
    if (content !== "") segments.push({ kind: "quote", content });
    quoteLines = [];
  };
  const flushText = () => {
    const content = textLines.join("\n").replace(/^\n+|\n+$/g, "");
    if (content !== "") segments.push({ kind: "text", content });
    textLines = [];
  };

  for (const line of lines) {
    if (/^>\s?/.test(line)) {
      if (textLines.length > 0) flushText();
      quoteLines.push(line.replace(/^>\s?/, ""));
    } else {
      if (quoteLines.length > 0) flushQuote();
      textLines.push(line);
    }
  }
  if (quoteLines.length > 0) flushQuote();
  if (textLines.length > 0) flushText();
  return segments;
}

/** Keeps a leading kind icon bound to the start of the link without forcing long labels (plain or formatted) to overflow. */
function bindLeadingIcon(icon: ReactNode, children: ReactNode): ReactNode {
  const splitLead = (value: string) => {
    const match = /^(\S+)([\s\S]*)$/.exec(value);
    if (!match) return null;
    const word = match[1] ?? "";
    const rest = match[2] ?? "";
    const glue = word.length > 20 ? word.slice(0, 4) : word;
    const tail = word.slice(glue.length) + rest;
    return { glue, tail };
  };
  if (typeof children === "string") {
    const parts = splitLead(children);
    if (parts) {
      return (
        <>
          <span className="whitespace-nowrap">
            {icon}
            {parts.glue}
          </span>
          {parts.tail}
        </>
      );
    }
  }
  if (Array.isArray(children) && children.length > 0) {
    const [first, ...others] = children as ReactNode[];
    return (
      <>
        {bindLeadingIcon(icon, first)}
        {others}
      </>
    );
  }
  if (isValidElement<{ children?: ReactNode }>(children)) {
    // Keep bold/italic wrappers intact while splitting their leading text so long formatted words still wrap.
    if (children.type === "strong" || children.type === "em" || children.type === "del") {
      return cloneElement(children, undefined, bindLeadingIcon(icon, children.props.children));
    }
    // For inline `<code>` inside an atlas link, only prevent wrapping when short; long code labels must wrap.
    if (typeof children.props.children === "string" && children.props.children.length <= 20) {
      return (
        <span className="whitespace-nowrap">
          {icon}
          {children}
        </span>
      );
    }
    return (
      <>
        {icon}
        {children}
      </>
    );
  }
  return (
    <>
      {icon}
      {children}
    </>
  );
}

function ChatInlineCode({ content, index }: { content: string; index: AtlasIndex }) {
  const insideLink = useContext(InsideChatLink);
  // Long paths break at their slashes, so table cells wrap cleanly.
  const rendered =
    content.includes("/") && content.length > 24 ? breakAfterSlashes(content) : content;
  const target = insideLink ? null : resolvePathTarget(index, content);
  const code = <CodeSpan text={content}>{rendered}</CodeSpan>;
  return target ? (
    <a data-path-link {...atlasLinkProps(index, target)}>
      {code}
    </a>
  ) : (
    code
  );
}

function chatUrlTransform(url: string): string {
  return url.toLowerCase().startsWith(ATLAS_SCHEME) ? url : defaultUrlTransform(url);
}

/** One block of a reply. It skips the parse while its own text stays the same. */
const MarkdownBlock = memo(function MarkdownBlock({
  text,
  components,
}: {
  text: string;
  components: Components;
}) {
  return (
    <ReactMarkdown
      remarkPlugins={REMARK_PLUGINS}
      urlTransform={chatUrlTransform}
      components={components}
    >
      {text}
    </ReactMarkdown>
  );
});

function ChatMarkdown({
  text,
  index,
  streaming = false,
}: {
  text: string;
  index: AtlasIndex;
  streaming?: boolean;
}) {
  const renderedText = streaming ? streamingSafeMarkdown(text) : text;
  // A reply that streamed in keeps its blocks once done, so its links and tables stay the same
  // elements. One that was already done takes a single parse, which costs less than its blocks do.
  const [streamed] = useState(streaming);
  const blocks = streamed ? splitMarkdownBlocks(renderedText) : [renderedText];
  // A set made on each render would remount every link and code block with each streamed token.
  const components = useMemo<Components>(
    () => ({
      h1: CHAT_H3,
      h2: CHAT_H3,
      h3: CHAT_H4,
      h4: CHAT_H5,
      h5: CHAT_H5,
      h6: CHAT_H5,
      img: () => null,
      table: ({ children }) => (
        <ScrollBox
          axis="x"
          fade="none"
          className="scroll-table"
          viewportClassName="table-wrap"
          viewportRender={<div role="region" aria-label="Table" />}
        >
          <table>{children}</table>
        </ScrollBox>
      ),
      pre: ({ children }) => <>{children}</>,
      code: ({ className, children }) => {
        const fenced = fencedCode(className, children);
        return fenced ? (
          <CodeBlock {...fenced} fadeBg="canvas" />
        ) : (
          <ChatInlineCode content={String(children)} index={index} />
        );
      },
      a: ({ href, children }) => {
        const link: AtlasLink | null = href
          ? parseAtlasHref(href, (id) => index.nodes.has(id))
          : null;
        const node = link ? index.nodes.get(link.nodeId) : undefined;
        if (link && node) {
          const icon = <NodeIcon node={node} size={12} className="mr-[3px] inline align-[-1px]" />;
          return (
            <InsideChatLink.Provider value={true}>
              <a {...atlasLinkProps(index, link)} className="ask-link [overflow-wrap:anywhere]">
                {bindLeadingIcon(icon, children)}
              </a>
            </InsideChatLink.Provider>
          );
        }
        if (href && /^https?:\/\//i.test(href)) {
          return (
            <InsideChatLink.Provider value={true}>
              <a href={href} target="_blank" rel="noreferrer noopener">
                {children}
              </a>
            </InsideChatLink.Provider>
          );
        }
        if (href && href.toLowerCase().startsWith(ATLAS_SCHEME)) {
          return (
            <span
              data-stale-atlas-link
              title="No longer in the atlas"
              className="cursor-help text-ink-secondary underline decoration-dotted decoration-signal-warning underline-offset-[3px]"
            >
              {children}
              <span className="sr-only"> (no longer in the atlas)</span>
            </span>
          );
        }
        return <span>{children}</span>;
      },
    }),
    [index],
  );
  return (
    <div className="prose ask-answer">
      {blocks.map((block, at) => (
        <Fragment key={at}>
          {/* One parse of the whole reply has a line break here too. */}
          {at > 0 ? "\n" : null}
          <MarkdownBlock text={block} components={components} />
        </Fragment>
      ))}
    </div>
  );
}

function ActionIcon({ action, index }: { action: ChatAction; index: AtlasIndex }) {
  if (action.type === "select_node" || action.type === "open_file") {
    const node = index.nodes.get(action.nodeId);
    if (node) return <NodeIcon node={node} size={13} className="shrink-0" />;
    return <FileText size={13} aria-hidden className="shrink-0 text-ink-muted" />;
  }
  switch (action.type) {
    case "highlight_nodes":
      return <Focus size={13} aria-hidden className="shrink-0 text-ink-secondary" />;
    case "clear_highlight":
      return <Layers size={13} aria-hidden className="shrink-0 text-ink-secondary" />;
    case "set_highlight":
    case "open_summary":
      return <Filter size={13} aria-hidden className="shrink-0 text-ink-secondary" />;
    case "set_lens":
      return <Compass size={13} aria-hidden className="shrink-0 text-ink-secondary" />;
    case "set_group_folded":
      return <FolderOpen size={13} aria-hidden className="shrink-0 text-ink-secondary" />;
    case "fit_map":
      return <Maximize size={13} aria-hidden className="shrink-0 text-ink-secondary" />;
    case "propose_config":
      return <SlidersHorizontal size={13} aria-hidden className="shrink-0 text-ink-secondary" />;
  }
}

function copyableMessage(message: ChatMessage, index: AtlasIndex): string {
  return message.text.replace(
    /\[([^\]\n]+)\]\(([^)\s]+)\)/g,
    (_match, label: string, href: string) => {
      if (!href.toLowerCase().startsWith(ATLAS_SCHEME)) return `${label} (${href})`;
      const parsed = parseAtlasHref(href, (id) => index.nodes.has(id));
      if (!parsed) return label;
      const node = index.nodes.get(parsed.nodeId);
      if (node && hasFiles(node) && parsed.path) {
        const file = node.files.find((item) => item.path === parsed.path);
        if (file) {
          const loc = parsed.line ? `:${parsed.line}` : parsed.section ? `#${parsed.section}` : "";
          return `${label} (${file.abs}${loc})`;
        }
      }
      return label;
    },
  );
}

function StreamingStatus({
  startedAt,
  statusText,
  steps,
}: {
  startedAt: number;
  statusText: string;
  steps: number;
}) {
  const seconds = useSecondsSince(startedAt);
  return (
    <div className="content-fade flex min-h-[min(1.75rem,36px)] min-w-0 items-center gap-1 text-[0.8125rem] whitespace-nowrap text-ink-muted touch:min-h-[44px]">
      <span
        aria-hidden
        className="mr-1 size-2 shrink-0 animate-pulse rounded-full bg-ink-primary motion-reduce:animate-none"
      />
      {/* Keep the tenth-of-a-second counter and step count outside the live region so screen readers only hear phase or tool changes. */}
      <span aria-hidden className="shrink-0 tabular-nums" data-chat-timer>
        {seconds.toFixed(1)}&nbsp;s ·
      </span>
      <span
        role="status"
        aria-live="polite"
        aria-atomic="true"
        className="min-w-0 truncate text-ink-secondary"
        title={statusText}
      >
        {statusText}
      </span>
      {steps > 0 ? (
        <span aria-hidden className="shrink-0">
          · {plural(steps, "step")}
        </span>
      ) : null}
    </div>
  );
}

function previewIdsForAction(action: ChatAction, index: AtlasIndex, stale: boolean): string[] {
  if (stale) return [];
  switch (action.type) {
    case "select_node":
    case "open_file":
      return index.nodes.has(action.nodeId) ? [action.nodeId] : [];
    case "highlight_nodes":
      return action.nodeIds.filter((id) => index.nodes.has(id));
    case "set_group_folded":
      return [action.groupId];
    case "set_lens":
      return action.provider !== null ? [`provider:${action.provider}`] : [];
    default:
      return [];
  }
}

function MessageItem({
  message,
  index,
  busy,
  rises,
  onRetry,
}: {
  message: ChatMessage;
  index: AtlasIndex;
  busy: boolean;
  /** It joins a Chat already in view, so it makes an entrance of its own. */
  rises: boolean;
  onRetry: (assistantId: string) => void;
}) {
  const entrance = rises ? "fade-up" : "";
  const stepsOpen = useChatStore((state) => state.openStepMessageIds.includes(message.id));
  const missingChips = useChatStore((state) => state.missingActionChips[message.id]);
  const toggleSteps = useChatStore((state) => state.toggleSteps);
  const markActionMissing = useChatStore((state) => state.markActionMissing);
  const currentAgent = useChatAgent((state) => state.label);

  if (message.role === "user") {
    const segments = splitUserMessage(message.text);
    const hasQuotes = segments.some((segment) => segment.kind === "quote");
    return (
      <article aria-label="You" className={`flex justify-end ${entrance}`} data-chat-role="user">
        <div className="max-w-[88%] rounded-lg border border-hairline bg-surface-elevated px-3 py-2 text-[0.875rem] leading-snug text-ink-primary">
          {hasQuotes ? (
            <div className="space-y-1.5">
              {segments.map((segment, at) =>
                segment.kind === "quote" ? (
                  <blockquote
                    // eslint-disable-next-line react/no-array-index-key -- message segments stay in fixed order
                    key={at}
                    className="border-l-2 border-control-edge pl-2.5 text-[0.8125rem] leading-snug whitespace-pre-wrap [overflow-wrap:anywhere] text-ink-secondary"
                  >
                    {segment.content}
                  </blockquote>
                ) : (
                  <p
                    // eslint-disable-next-line react/no-array-index-key -- message segments stay in fixed order
                    key={at}
                    className="whitespace-pre-wrap [overflow-wrap:anywhere]"
                  >
                    {segment.content}
                  </p>
                ),
              )}
            </div>
          ) : (
            <div className="whitespace-pre-wrap [overflow-wrap:anywhere]">{message.text}</div>
          )}
        </div>
      </article>
    );
  }

  const actions = message.actions ?? [];
  const proposals = actions.filter((action) => action.type === "propose_config");
  const chips = actions.flatMap((action, at) =>
    action.type === "propose_config" ? [] : [{ action, at }],
  );
  const agentName = message.backend ? AGENT_SHORT_NAME[message.backend] : (currentAgent ?? "Agent");
  const steps = message.steps ?? [];
  const hasText = message.text.trim() !== "";
  const isDone = message.state === "done";

  if (message.state === "streaming" && !hasText && actions.length === 0 && steps.length === 0) {
    return (
      <article
        aria-label={agentName}
        data-chat-role="assistant"
        data-chat-state="streaming"
        className="sr-only"
      >
        Replying
      </article>
    );
  }

  return (
    <article
      aria-label={agentName}
      className={`min-w-0 space-y-2 ${entrance}`}
      data-chat-role="assistant"
      data-chat-state={message.state}
    >
      {hasText ? <ChatMarkdown text={message.text} index={index} streaming={!isDone} /> : null}

      {proposals.map((proposal) => (
        <ProposalCard key={proposal.proposalId} proposal={proposal} />
      ))}

      {chips.length > 0 ? (
        <div className="flex flex-wrap gap-1.5" role="group" aria-label="UI actions">
          {chips.map(({ action, at }) => {
            const stale = missingChips?.includes(at) ?? false;
            const previewIds = previewIdsForAction(action, index, stale);
            return (
              <button
                // eslint-disable-next-line react/no-array-index-key -- actions stay in execution order
                key={`${action.type}-${at}`}
                type="button"
                data-chat-action={action.type}
                aria-disabled={stale || undefined}
                className={`pressable content-fade inline-flex max-w-full items-center gap-1.5 rounded-md border bg-canvas px-2 py-1 text-left text-[0.78125rem] leading-tight touch:min-h-[44px] ${
                  stale
                    ? "border-hairline text-ink-muted"
                    : "border-control-edge text-ink hover:border-ink-primary hover:bg-surface-elevated hover:text-ink-primary"
                }`}
                {...previewHandlers(previewIds, "chat")}
                onClick={() => {
                  if (stale) return;
                  useUi.getState().clearMapPreview("chat");
                  const ok = executeChatAction(action, index, {
                    source: "user",
                    dismissChat: () => useChatStore.getState().dismiss(),
                  });
                  if (!ok) markActionMissing(message.id, at);
                }}
              >
                <ActionIcon action={action} index={index} />
                <span className="truncate">
                  {action.label}
                  {stale ? " (gone)" : ""}
                </span>
              </button>
            );
          })}
        </div>
      ) : null}

      {/* The steps lead this row, so the toggle stays put when the reply ends and its time arrives.
          Holding the row's height once text starts streaming prevents a jump when Copy mounts. */}
      {steps.length > 0 || isDone || (message.state === "streaming" && hasText) ? (
        <div className="space-y-1 pt-0.5">
          <div className="flex min-h-[min(1.75rem,36px)] flex-wrap items-center gap-x-2 gap-y-1 text-[0.75rem] text-ink-muted touch:min-h-[44px]">
            {steps.length > 0 ? (
              <button
                type="button"
                aria-expanded={stepsOpen}
                className="pressable -ml-1 inline-flex min-h-6 items-center gap-1 rounded px-1 py-0.5 text-[0.75rem] text-ink-muted hover:text-ink-primary touch:-my-2 touch:min-h-[44px]"
                onClick={() => toggleSteps(message.id)}
              >
                <ChevronRight
                  size={12}
                  aria-hidden
                  className={`transition-transform duration-(--dur-mid) ease-out-soft ${
                    stepsOpen ? "rotate-90" : ""
                  }`}
                />
                {plural(steps.length, "step")}
              </button>
            ) : null}
            {isDone && (message.seconds !== undefined || message.model) ? (
              <span className="tabular-nums" title={message.model}>
                {message.seconds !== undefined ? `${message.seconds}\u00a0s` : message.model}
              </span>
            ) : null}
            {isDone && hasText ? (
              <span className="ml-auto">
                <CopyIconButton label="Copy" getText={() => copyableMessage(message, index)} />
              </span>
            ) : null}
          </div>
          {steps.length > 0 ? (
            <Fold open={stepsOpen}>
              <StepTrace steps={steps} index={index} />
            </Fold>
          ) : null}
        </div>
      ) : null}

      {message.state === "error" ? (
        <div
          role="alert"
          className="content-fade flex flex-wrap items-start gap-2 rounded-lg border border-control-edge bg-canvas px-3 py-2"
        >
          <SeverityMark severity="error" onCap="text-[0.84375rem] leading-snug" />
          <p className="min-w-0 flex-1 basis-36 text-[0.84375rem] leading-snug text-ink-primary">
            {message.errorMessage ?? "The local server did not answer."}
          </p>
          {message.retryText ? (
            <Button disabled={busy} onClick={() => onRetry(message.id)}>
              <RotateCcw size={14} aria-hidden />
              Try again
            </Button>
          ) : null}
        </div>
      ) : message.state === "cancelled" ? (
        <div
          className="flex flex-wrap items-center gap-2 text-[0.8125rem] text-ink-muted"
          role="status"
        >
          <span>Stopped.</span>
          {message.retryText ? (
            <Button variant="ghost" disabled={busy} onClick={() => onRetry(message.id)}>
              <RotateCcw size={13} aria-hidden />
              Ask again
            </Button>
          ) : null}
        </div>
      ) : null}
    </article>
  );
}

type ResizeEdge = "left" | "top" | "corner";
const RESIZE_STEP = 32;
/** How far a Page key moves, so the last lines read stay in sight as the first of the next page. */
const PAGE_SHARE = 0.85;
let handledFocusNonce = 0;
const keepSavedScroll = () => undefined;

function placeCaretAtEnd(input: HTMLTextAreaElement | null): void {
  if (!input) return;
  const end = input.value.length;
  input.setSelectionRange(end, end);
  input.scrollTop = input.scrollHeight;
}

function syncComposerHeight(input: HTMLTextAreaElement | null): void {
  if (!input) return;
  if (input.value === "") {
    input.style.height = "";
    return;
  }
  const panel = input.closest<HTMLElement>("[data-chat-panel]");
  const panelHeight = panel?.clientHeight ?? window.innerHeight;
  const headerHeight = panel?.querySelector<HTMLElement>(":scope > header")?.offsetHeight ?? 0;
  const composer = panel?.lastElementChild instanceof HTMLElement ? panel.lastElementChild : null;
  const composerChrome = composer ? Math.max(0, composer.offsetHeight - input.offsetHeight) : 0;
  input.style.height = "auto";
  const rootPx = Number.parseFloat(getComputedStyle(document.documentElement).fontSize) || 16;
  const cap = window.innerHeight < 500 ? 72 : 144;
  // Reserve room for the transcript so a long draft plus a 2-line mobile map banner never hides replies.
  const minTranscript = Math.min(96, Math.floor(panelHeight * 0.35));
  const available = Math.max(40, panelHeight - headerHeight - composerChrome - minTranscript);
  const panelCap = Math.max(40, Math.min(Math.floor(panelHeight * 0.34), available));
  const maxHeight = Math.min(Math.round(rootPx * 7), cap, panelCap);
  input.style.height = `${Math.min(input.scrollHeight, maxHeight)}px`;
}
/**
 * Multi-turn read-only chat rendered as a docked right rail (`>= 1200 px`), floating bottom-right
 * card inside `<main>`, or flush tab inside the unified mobile sheet (`< 768 px`). Each of these
 * is a copy of its own, and one may still be closing when the conversation moves to the next.
 */
export function ChatPanel({
  index,
  layout: current,
  presentation,
  sheetExpanded,
}: {
  index: AtlasIndex;
  layout: ChatLayout;
  /** The one this copy draws. It closes once the layout asks for another. */
  presentation: ChatLayout["presentation"];
  /** Mobile sheet height state so the composer recalculates its height cap on collapse/expand. */
  sheetExpanded?: boolean;
}) {
  const chatOpen = useUi((state) => state.chatOpen);
  const chatMinimized = useUi((state) => state.chatMinimized);
  const chatSizeAnimating = useUi((state) => state.chatSizeAnimating);
  const chatSizeSettled = useUi((state) => state.chatSizeSettled);
  const setChatResizing = useUi((state) => state.setChatResizing);
  const setChatMode = useUi((state) => state.setChatMode);
  const minimizeChat = useUi((state) => state.minimizeChat);
  const setChatPanelSize = useUi((state) => state.setChatPanelSize);
  const selectedId = useUi((state) => state.selectedId);
  const openFile = useUi((state) => state.openFile);
  const tab = useUi((state) => state.tab);
  const lens = useUi((state) => (state.mapFocus?.kind === "lens" ? state.mapFocus.provider : null));
  const findingFilter = useUi((state) => state.findingFilter);

  const messages = useChatStore((state) => state.messages);
  const draft = useChatStore((state) => state.draft);
  const queuedText = useChatStore((state) => state.queuedText);
  const unreadStatus = useChatStore((state) => state.unreadStatus);
  const lastClosed = useChatStore((state) => state.lastClosed);
  const isAtBottom = useChatStore((state) => state.scroll.pinned);
  const pinNonce = useChatStore((state) => state.pinNonce);
  const focusNonce = useChatStore((state) => state.focusNonce);
  const setDraft = useChatStore((state) => state.setDraft);
  const setScroll = useChatStore((state) => state.setScroll);
  const queueFollowUp = useChatStore((state) => state.queueFollowUp);
  const clearQueued = useChatStore((state) => state.clearQueued);
  const openComposer = useChatStore((state) => state.openComposer);
  const send = useChatStore((state) => state.send);
  const retry = useChatStore((state) => state.retry);
  const stop = useChatStore((state) => state.stop);
  const resumeLastClosed = useChatStore((state) => state.resumeLastClosed);
  const clear = useChatStore((state) => state.clear);
  const close = useChatStore((state) => state.close);
  const chatUndoVisible = useHasVisibleUndo("chat-clear");
  const agentInfo = useAgentInfo();
  const agentLabel = useChatAgent((state) => state.label);
  const noAgent = agentInfo.installed !== null && agentInfo.installed.length === 0;

  const inputRef = useRef<HTMLTextAreaElement | null>(null);
  const panelRef = useRef<HTMLElement | null>(null);
  const dragRef = useRef<{
    edge: ResizeEdge;
    startX: number;
    startY: number;
    startW: number;
    startH: number;
  } | null>(null);

  const streamingMsg = messages.find((message) => message.state === "streaming");
  const streaming = streamingMsg !== undefined;
  const lastMsg = messages.at(-1);
  const lastFailed = lastMsg?.role === "assistant" && lastMsg.state === "error";
  const isError = unreadStatus === "error" || lastFailed;

  // Hold the displayed transcript, its scroll, its size and the pill label steady across a brief exit.
  const panelOpen = chatOpen && !chatMinimized && current.presentation === presentation;
  const [shownLayout, setShownLayout] = useState(current);
  if (panelOpen && shownLayout !== current) setShownLayout(current);
  const layout = panelOpen ? current : shownLayout;
  const [shownMessages, setShownMessages] = useState(messages);
  if (panelOpen && shownMessages !== messages) setShownMessages(messages);
  const displayMessages = panelOpen ? messages : shownMessages;
  const displayStreamingMsg = displayMessages.find((message) => message.state === "streaming");
  // The conversation as this copy came into view. It enters as one with the panel.
  const [standing, setStanding] = useState(messages);
  if ((!panelOpen || messages.length === 0) && standing !== messages) setStanding(messages);
  const getSavedScroll = useCallback(() => useChatStore.getState().scroll, []);
  const { viewportRef, jumpToBottom } = useStickToBottom(
    displayMessages.length,
    pinNonce,
    displayMessages.length > 0,
    displayStreamingMsg !== undefined,
    getSavedScroll,
    panelOpen ? setScroll : keepSavedScroll,
  );

  const focusComposerSoon = useCallback(() => {
    requestAnimationFrame(() => {
      const input = inputRef.current;
      syncComposerHeight(input);
      // Ignore modal dialogs (CommandPalette, DiagramLightbox), but never let a Base UI Toast
      // (`role="dialog"` on `.toast`) block composer focus after New chat or Undo.
      if (useUi.getState().paletteOpen || document.querySelector('[role="dialog"]:not(.toast)')) {
        return;
      }
      if (!input) return;
      if (document.activeElement !== input) {
        input.focus({ preventScroll: true });
        placeCaretAtEnd(input);
      }
    });
  }, []);

  useOnChange(draft, () => {
    syncComposerHeight(inputRef.current);
  });

  useOnChange(layout.mapHeight < 500, () => {
    syncComposerHeight(inputRef.current);
  });

  useOnChange(sheetExpanded, () => {
    requestAnimationFrame(() => syncComposerHeight(inputRef.current));
  });

  useElementResize(
    panelRef,
    () => {
      syncComposerHeight(inputRef.current);
    },
    panelOpen,
  );

  useOnChange(focusNonce, (next) => {
    if (!panelOpen || next === handledFocusNonce) return;
    handledFocusNonce = next;
    focusComposerSoon();
  });

  /** A kept draft comes back at its end, caret after it, so typing carries it on. */
  const attachInput = useCallback(
    (element: HTMLTextAreaElement | null) => {
      inputRef.current = element;
      if (!element) return;
      syncComposerHeight(element);
      placeCaretAtEnd(element);
      const currentNonce = useChatStore.getState().focusNonce;
      if (currentNonce !== handledFocusNonce) {
        handledFocusNonce = currentNonce;
        focusComposerSoon();
      }
    },
    [focusComposerSoon],
  );

  const selectedNode = selectedId ? index.nodes.get(selectedId) : undefined;
  const viewedPath =
    tab === "read" && selectedNode?.kind === "skill" && selectedNode.files.length > 1
      ? (openFile?.path ?? defaultFile(selectedNode)?.path)
      : undefined;
  const contextLabel =
    selectedNode && viewedPath ? `${selectedNode.name} / ${viewedPath}` : selectedNode?.name;

  const isDesktop = presentation !== "mobile-tab";
  const isFloating = presentation === "floating";
  // The pill sits over the map whether Chat docks or floats, so the copy there draws it.
  const pillOpen = chatOpen && chatMinimized && isFloating;

  usePreserveChatFocus(panelRef, panelOpen, presentation);

  const panelPresence = usePresence(panelOpen && isFloating, DUR_BASE);
  const pillPresence = usePresence(pillOpen, DUR_FAST);

  const [shownQueued, setShownQueued] = useState(queuedText);
  if (queuedText !== null && shownQueued !== queuedText) setShownQueued(queuedText);
  const displayQueued = queuedText ?? shownQueued;

  const pillTurnCount = messages.filter((item) => item.role === "user").length;
  const livePillKind: "streaming" | "error" | "reply" | "idle" = streaming
    ? "streaming"
    : isError
      ? "error"
      : unreadStatus === "reply"
        ? "reply"
        : "idle";
  const livePillLabel = streaming
    ? `Chat · ${chatStreamingPhase(streamingMsg?.status?.text)}`
    : isError
      ? "Chat · Failed"
      : unreadStatus === "reply"
        ? "Chat · Reply ready"
        : pillTurnCount > 0
          ? `Chat (${pillTurnCount})`
          : draft.trim().length > 0 || queuedText !== null
            ? "Chat · Draft"
            : "Chat";
  const [shownPill, setShownPill] = useState({ kind: livePillKind, label: livePillLabel });
  if (pillOpen && (shownPill.kind !== livePillKind || shownPill.label !== livePillLabel)) {
    setShownPill({ kind: livePillKind, label: livePillLabel });
  }
  const displayPill = pillOpen ? { kind: livePillKind, label: livePillLabel } : shownPill;

  const [shownReply, setShownReply] = useState(displayStreamingMsg);
  if (displayStreamingMsg !== undefined && shownReply !== displayStreamingMsg) {
    setShownReply(displayStreamingMsg);
  }
  const stripReply = displayStreamingMsg ?? shownReply;
  const stripPresence = usePresence(displayStreamingMsg !== undefined, DUR_MID);
  const jumpPresence = usePresence(displayMessages.length > 0 && !isAtBottom, DUR_FAST);

  if (isFloating && !panelPresence.mounted && !pillPresence.mounted) return null;

  const panelClosing = panelPresence.phase === "closing";
  const pillClosing = pillPresence.phase === "closing";

  const trimmed = draft.trim();
  const hasContent = displayMessages.length > 0 || trimmed.length > 0 || queuedText !== null;
  const effectiveLength =
    streaming && queuedText && trimmed.length > 0
      ? queuedText.length + 1 + trimmed.length
      : trimmed.length;
  const tooLong = effectiveLength > CHAT_MAX_LENGTH;
  const canSend = trimmed.length > 0 && !tooLong && !noAgent;

  const startResize = (edge: ResizeEdge) => (event: PointerEvent<HTMLDivElement>) => {
    event.preventDefault();
    event.currentTarget.setPointerCapture(event.pointerId);
    setChatResizing(true);
    const rect = panelRef.current?.getBoundingClientRect();
    dragRef.current = {
      edge,
      startX: event.clientX,
      startY: event.clientY,
      startW: rect?.width ?? layout.width,
      startH: rect?.height ?? layout.height,
    };
  };

  const moveResize = (event: PointerEvent<HTMLDivElement>) => {
    const drag = dragRef.current;
    if (!drag || !event.currentTarget.hasPointerCapture(event.pointerId)) return;
    const dx = drag.startX - event.clientX;
    const dy = drag.startY - event.clientY;
    const width =
      drag.edge === "left" || drag.edge === "corner"
        ? Math.min(layout.maxW, Math.max(layout.minW, drag.startW + dx))
        : layout.width;
    const height =
      drag.edge === "top" || drag.edge === "corner"
        ? Math.min(layout.maxH, Math.max(layout.minH, drag.startH + dy))
        : layout.height;
    setChatPanelSize({ width, height });
  };

  const endResize = (event: PointerEvent<HTMLDivElement>) => {
    if (event.currentTarget.hasPointerCapture(event.pointerId) || dragRef.current !== null) {
      dragRef.current = null;
      setChatResizing(false);
    }
  };

  const onWidthSeparatorKey = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key === "ArrowLeft") {
      setChatPanelSize(
        {
          width: Math.min(layout.maxW, layout.width + RESIZE_STEP),
          height: layout.height,
        },
        { animate: true },
      );
    } else if (event.key === "ArrowRight") {
      setChatPanelSize(
        {
          width: Math.max(layout.minW, layout.width - RESIZE_STEP),
          height: layout.height,
        },
        { animate: true },
      );
    } else if (event.key === "Home") {
      setChatPanelSize({ width: layout.minW, height: layout.height }, { animate: true });
    } else if (event.key === "End") {
      setChatPanelSize({ width: layout.maxW, height: layout.height }, { animate: true });
    } else {
      return;
    }
    event.preventDefault();
  };

  const onHeightSeparatorKey = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key === "ArrowUp") {
      setChatPanelSize(
        {
          width: layout.width,
          height: Math.min(layout.maxH, layout.height + RESIZE_STEP),
        },
        { animate: true },
      );
    } else if (event.key === "ArrowDown") {
      setChatPanelSize(
        {
          width: layout.width,
          height: Math.max(layout.minH, layout.height - RESIZE_STEP),
        },
        { animate: true },
      );
    } else if (event.key === "Home") {
      setChatPanelSize({ width: layout.width, height: layout.minH }, { animate: true });
    } else if (event.key === "End") {
      setChatPanelSize({ width: layout.width, height: layout.maxH }, { animate: true });
    } else {
      return;
    }
    event.preventDefault();
  };

  const submit = () => {
    if (!canSend) return;
    if (streaming) {
      queueFollowUp(trimmed);
    } else {
      send(trimmed, index);
    }
  };

  /** Brings the queued follow-up, or else the last question, back into an empty composer. */
  const recallPrompt = () => {
    const lastPrompt = messages.findLast((message) => message.role === "user")?.text;
    if (queuedText !== null) clearQueued(true);
    else if (lastPrompt !== undefined) setDraft(lastPrompt);
    else return;
    requestAnimationFrame(() => {
      placeCaretAtEnd(inputRef.current);
    });
  };

  const onKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    // Enter also accepts an input method's suggestion, which is not a send.
    if (
      event.key === "Enter" &&
      !event.shiftKey &&
      !event.nativeEvent.isComposing &&
      event.keyCode !== 229
    ) {
      event.preventDefault();
      submit();
      return;
    }
    const modified = event.shiftKey || event.ctrlKey || event.metaKey || event.altKey;
    if (event.key === "ArrowUp" && draft === "" && !modified) {
      event.preventDefault();
      recallPrompt();
      return;
    }
    // A draft short enough to show whole has no pages of its own, so Page keys read the reply.
    const direction = event.key === "PageDown" ? 1 : event.key === "PageUp" ? -1 : 0;
    const input = event.currentTarget;
    if (direction !== 0 && !modified && input.scrollHeight <= input.clientHeight + 2) {
      const body = panelRef.current?.querySelector<HTMLElement>("[data-chat-body]");
      if (body) {
        body.scrollBy({ top: direction * body.clientHeight * PAGE_SHARE });
        event.preventDefault();
      }
    }
  };

  // The starters matter more than the rest of the greeting where both do not fit.
  const briefGreeting = layout.mapHeight < 500 || layout.height < 400;
  // Short floating Chat reclaims composer height by folding to one row and moving the picker into its uncrowded header.
  const compactComposer = isFloating && (layout.shortDesktopMap || layout.height < 380);
  const showWidthHandle = !layout.narrowDesktopMap && layout.maxW > layout.minW + 8;
  const showHeightHandle = !layout.shortDesktopMap && layout.maxH > layout.minH + 8;
  const showCornerHandle = showWidthHandle && showHeightHandle;

  const desktopHeader = isDesktop ? (
    <header className="flex shrink-0 items-center gap-1 border-b border-hairline px-[12px] py-[8px]">
      <MessageSquare size={15} aria-hidden className="shrink-0 text-ink-secondary" />
      {compactComposer ? (
        <div className="group/compact mr-auto flex min-w-0 items-center gap-1">
          <h2 className="min-w-0 truncate font-display text-[0.875rem] font-semibold text-ink-primary group-has-[[data-agent-picker]]/compact:sr-only">
            Chat
          </h2>
          <AgentPicker info={agentInfo} busy={streaming} side="bottom" compact />
        </div>
      ) : (
        <h2 className="mr-auto min-w-0 truncate font-display text-[0.875rem] font-semibold text-ink-primary">
          Chat
        </h2>
      )}
      {displayMessages.length > 0 ? (
        <IconButton label="New chat" side="bottom" size="sm" onClick={() => clear()}>
          <SquarePen size={14} aria-hidden />
        </IconButton>
      ) : null}
      {layout.canDock ? (
        <IconButton
          data-chat-dock-toggle
          label={presentation === "docked" ? "Float chat over map" : "Dock chat to side"}
          side="bottom"
          size="sm"
          onClick={(event) => {
            event.currentTarget.focus({ preventScroll: true });
            setChatMode(presentation === "docked" ? "floating" : "docked");
          }}
        >
          {presentation === "docked" ? (
            <PictureInPicture2 size={14} aria-hidden />
          ) : (
            <PanelRight size={14} aria-hidden />
          )}
        </IconButton>
      ) : null}
      {hasContent ? (
        <IconButton
          label="Minimize chat"
          {...(!streaming ? { keys: "Esc" } : {})}
          side="bottom"
          size="sm"
          onClick={() => {
            minimizeChat();
            focusFirstSoon(["[data-chat-pill] button", CHAT_TOGGLE]);
          }}
        >
          <Minus size={15} aria-hidden />
        </IconButton>
      ) : null}
      <IconButton
        label="Close chat"
        {...(!streaming && !hasContent ? { keys: "Esc" } : {})}
        side="bottom"
        size="sm"
        onClick={() => {
          close();
          focusSoon(CHAT_TOGGLE);
        }}
      >
        <X size={15} aria-hidden />
      </IconButton>
    </header>
  ) : null;

  const emptyAtlas = index.atlas.nodes.length === 0;
  const hasDraft = draft.trim().length > 0;
  const starters = emptyAtlas
    ? hasDraft
      ? []
      : [CHAT_SETUP_PROMPT]
    : starterPrompts(index, { selectedId, lens, findingFilter });

  const bodyAndComposer = (
    <>
      <div className="relative flex min-h-0 flex-1 flex-col overflow-hidden">
        <ScrollBox
          fadeBg="surface"
          className="min-h-0 flex-1"
          viewportRef={viewportRef}
          viewportClassName="px-[12px] py-3"
          viewportTabIndex={-1}
          viewportRender={<div data-chat-body />}
        >
          {displayMessages.length === 0 && noAgent ? (
            <NoAgent />
          ) : displayMessages.length === 0 ? (
            <div className="space-y-3 py-1">
              <p className="text-[0.875rem] leading-relaxed text-ink-secondary touch:[@media(max-height:499px)]:sr-only">
                {emptyAtlas ? (
                  hasDraft ? (
                    <>
                      Send the draft below to inspect your folders and propose a{" "}
                      <code className="font-mono text-[0.85em]">config.json</code> update. Nothing
                      is written until you click Apply, and any applied change can be undone.
                    </>
                  ) : (
                    <>
                      Ask about your folders or run a setup check below to propose a{" "}
                      <code className="font-mono text-[0.85em]">config.json</code> update. Nothing
                      is written until you click Apply, and any applied change can be undone.
                    </>
                  )
                ) : (
                  <>
                    Ask about your skills, files, MCP servers or findings.
                    {briefGreeting ? null : (
                      <>
                        {" "}
                        I can open files to a section, highlight cards on the map and answer
                        follow-ups without changing anything on disk.
                        <span className="touch:hidden">
                          {" "}
                          To ask about a passage, select it and press ?.
                        </span>
                      </>
                    )}
                  </>
                )}
              </p>
              <AgentNote
                info={agentInfo}
                named={agentInfo.installed !== null && agentInfo.installed.length < 2}
              />
              {starters.length > 0 ? (
                <div className="flex flex-col gap-1.5">
                  {starters.map((prompt) => (
                    <button
                      key={prompt}
                      type="button"
                      className="pressable rounded-lg border border-control-edge bg-canvas px-3 py-2 text-left text-[0.8125rem] leading-snug text-ink hover:border-ink-primary hover:bg-surface-elevated hover:text-ink-primary touch:min-h-[44px]"
                      onClick={() => send(prompt, index)}
                    >
                      {prompt}
                    </button>
                  ))}
                </div>
              ) : null}
              {lastClosed && lastClosed.messages.length > 0 && !chatUndoVisible ? (
                <button
                  type="button"
                  data-chat-resume
                  className="pressable content-fade inline-flex items-center gap-1.5 rounded-md px-2 py-1 text-[0.8125rem] text-ink-secondary hover:bg-surface-elevated hover:text-ink-primary touch:min-h-[44px]"
                  onClick={resumeLastClosed}
                >
                  <RotateCcw size={13} aria-hidden />
                  Resume last chat (
                  {plural(
                    lastClosed.messages.filter((item) => item.role === "user").length,
                    "turn",
                  )}
                  )
                </button>
              ) : null}
            </div>
          ) : (
            <div className="space-y-4">
              {displayMessages.map((message) => (
                <MessageItem
                  key={message.id}
                  message={message}
                  index={index}
                  busy={streaming}
                  rises={!standing.some((item) => item.id === message.id)}
                  onRetry={(assistantId) => retry(assistantId, index)}
                />
              ))}
            </div>
          )}
        </ScrollBox>
        {jumpPresence.mounted ? (
          <div
            data-phase={jumpPresence.phase}
            inert={jumpPresence.phase === "closing"}
            className="chat-pill-anim absolute right-3 bottom-3 z-20 flex touch:bottom-1"
          >
            <button
              type="button"
              data-chat-jump-latest
              className="pressable group/jump inline-flex items-center rounded-full touch:min-h-[44px]"
              onClick={(event) => {
                jumpToBottom();
                // This button leaves with the jump. A tap must not open a phone's keyboard, so
                // only a keyboard press moves on to the composer.
                const next =
                  event.detail === 0
                    ? inputRef.current
                    : panelRef.current?.querySelector<HTMLElement>("[data-chat-body]");
                next?.focus({ preventScroll: true });
              }}
            >
              <span className="inline-flex min-h-[min(1.75rem,36px)] items-center gap-1.5 rounded-full border border-control-edge bg-surface-elevated px-2.5 py-0.5 text-[0.75rem] font-medium text-ink-primary shadow-popover group-hover/jump:border-ink-primary">
                <ArrowDown size={13} aria-hidden />
                Jump to latest
              </span>
            </button>
          </div>
        ) : null}
      </div>

      {/* Takes room only while the agent replies, then folds away and hands it back to the reply. */}
      {stripPresence.mounted && stripReply?.startedAt !== undefined ? (
        <div data-chat-dock data-open={stripPresence.phase !== "closing"} className="fold shrink-0">
          <div className="fold-inner">
            <div className="border-t border-hairline px-[12px] py-1.5 touch:py-0">
              <StreamingStatus
                startedAt={stripReply.startedAt}
                statusText={stripReply.status?.text ?? "Thinking…"}
                steps={stripReply.status?.steps ?? 0}
              />
            </div>
          </div>
        </div>
      ) : null}

      <div className="shrink-0 border-t border-hairline px-[12px] py-[10px]">
        <Fold open={queuedText !== null}>
          {displayQueued ? (
            <div
              data-chat-queued
              className="mb-1.5 flex items-center gap-1 rounded-md border border-control-edge bg-canvas p-1 text-[0.75rem] text-ink-secondary"
            >
              <Tip label="Edit queued message" side="top">
                <button
                  type="button"
                  className="pressable min-w-0 flex-1 self-stretch truncate rounded px-1.5 text-left hover:bg-surface-elevated hover:text-ink-primary touch:min-h-[44px]"
                  onClick={recallPrompt}
                >
                  <strong className="font-medium text-ink-primary">Next:</strong>{" "}
                  {displayQueued.replaceAll(/\s*\n+\s*/g, " · ")}
                  <span className="sr-only">, edit queued message</span>
                </button>
              </Tip>
              <IconButton
                label="Remove queued message"
                size="sm"
                onClick={() => clearQueued(false)}
              >
                <X size={12} aria-hidden />
              </IconButton>
            </div>
          ) : null}
        </Fold>
        <div className="rounded-lg border border-control-edge bg-canvas transition-[border-color] duration-(--dur-fast) focus-within:border-ink-primary">
          {isDesktop && contextLabel ? (
            <div
              data-chat-context
              className="flex items-center gap-1.5 border-b border-hairline px-2.5 py-1 text-[0.75rem] text-ink-muted"
            >
              <span className="truncate">Viewing {contextLabel}</span>
            </div>
          ) : null}
          {/* Short floating panels and landscape mobile sheets collapse to one row so the conversation keeps its height. */}
          <div
            className={
              compactComposer
                ? "flex items-end gap-2 px-2.5 py-1.5"
                : isDesktop
                  ? undefined
                  : "[@media(max-height:499px)]:flex [@media(max-height:499px)]:items-end [@media(max-height:499px)]:gap-2 [@media(max-height:499px)]:px-2.5 [@media(max-height:499px)]:py-1.5"
            }
          >
            <label
              className={`flex min-w-0 cursor-text ${
                compactComposer
                  ? "flex-1"
                  : isDesktop
                    ? "px-2.5 pt-2 pb-1 touch:min-h-[44px] touch:items-center touch:py-1.5"
                    : "px-2.5 pt-2 pb-1 touch:min-h-[44px] touch:items-center touch:py-1.5 [@media(max-height:499px)]:flex-1 [@media(max-height:499px)]:p-0"
              }`}
            >
              <textarea
                ref={attachInput}
                data-chat-input
                rows={1}
                aria-label={`Message ${agentLabel ?? "the agent"} about your setup`}
                readOnly={noAgent}
                aria-disabled={noAgent || undefined}
                aria-describedby={noAgent ? NO_AGENT_REASON_ID : undefined}
                placeholder={
                  noAgent
                    ? "Install an agent CLI to chat"
                    : streaming
                      ? queuedText
                        ? "Add to queued follow-up…"
                        : "Queue a follow-up…"
                      : displayMessages.length > 0
                        ? "Ask a follow-up…"
                        : isDesktop || !agentLabel
                          ? "Ask about your setup…"
                          : `Ask ${agentLabel}…`
                }
                value={draft}
                onChange={(event) => {
                  setDraft(event.target.value);
                  syncComposerHeight(event.currentTarget);
                }}
                onKeyDown={onKeyDown}
                className={`scroll-none max-h-[min(7rem,144px,28dvh)] w-full resize-none bg-transparent text-[0.875rem] leading-snug text-ink-primary outline-none placeholder:text-ink-muted [@media(max-height:499px)]:max-h-[64px] ${
                  compactComposer
                    ? "min-h-[32px] py-[5px] touch:min-h-[44px] touch:py-[11px]"
                    : "min-h-[28px] py-[2px] touch:min-h-[32px] touch:py-[4px]"
                } ${draft === "" ? "overflow-hidden placeholder:truncate" : ""}`}
              />
            </label>
            <div
              className={`flex items-center justify-between gap-2 ${
                compactComposer
                  ? "shrink-0"
                  : isDesktop
                    ? "px-1.5 pb-1.5"
                    : "px-1.5 pb-1.5 [@media(max-height:499px)]:shrink-0 [@media(max-height:499px)]:p-0"
              }`}
            >
              {compactComposer ? null : (
                <div
                  className={`flex min-w-0 items-center ${
                    isDesktop ? "" : "[@media(max-height:499px)]:hidden"
                  }`}
                >
                  <AgentPicker info={agentInfo} busy={streaming} side="top" />
                </div>
              )}
              {streaming ? (
                <span className="ml-auto flex shrink-0 items-center gap-1">
                  {canSend ? (
                    <button
                      type="button"
                      aria-label={queuedText ? "Add to queued follow-up" : "Queue follow-up"}
                      className="pressable inline-flex size-[min(2rem,40px)] shrink-0 items-center justify-center rounded-md bg-ink-primary text-canvas hover:opacity-88 touch:size-[44px]"
                      onClick={submit}
                    >
                      <ArrowUp size={15} aria-hidden />
                    </button>
                  ) : null}
                  <IconButton
                    label="Stop"
                    keys="Esc"
                    side="top"
                    className="size-[min(2rem,40px)] shrink-0 border border-control-edge bg-surface-elevated text-ink-primary hover:border-ink-primary touch:size-[44px]"
                    onClick={() => {
                      stop();
                      inputRef.current?.focus({ preventScroll: true });
                    }}
                  >
                    <Square size={12} aria-hidden className="fill-current" />
                  </IconButton>
                </span>
              ) : (
                <button
                  type="button"
                  aria-label="Send message"
                  disabled={!canSend}
                  className={`pressable ml-auto inline-flex size-[min(2rem,40px)] shrink-0 items-center justify-center rounded-md touch:size-[44px] ${
                    canSend
                      ? "bg-ink-primary text-canvas hover:opacity-88"
                      : "cursor-default border border-edge bg-surface-elevated text-ink-muted"
                  }`}
                  onClick={submit}
                >
                  <ArrowUp size={15} aria-hidden />
                </button>
              )}
            </div>
          </div>
        </div>
        {tooLong ? (
          <p
            className="mt-1.5 flex items-center gap-1.5 text-[0.78125rem] text-ink-primary"
            role="alert"
          >
            <SeverityMark severity="error" onCap="text-[0.78125rem] leading-snug" />
            <span className="tabular-nums">
              {effectiveLength.toLocaleString()} / {CHAT_MAX_LENGTH.toLocaleString()}: shorten by{" "}
              {(effectiveLength - CHAT_MAX_LENGTH).toLocaleString()}.
            </span>
          </p>
        ) : effectiveLength >= CHAT_MAX_LENGTH - 400 ? (
          <p className="mt-1.5 text-right text-[0.75rem] text-ink-muted tabular-nums">
            {effectiveLength.toLocaleString()} / {CHAT_MAX_LENGTH.toLocaleString()}
          </p>
        ) : null}
      </div>
    </>
  );

  if (!isFloating) {
    return (
      <section
        ref={panelRef}
        data-chat-panel
        data-chat-mode={presentation}
        data-closing={panelOpen ? undefined : "true"}
        aria-label={chatToggleLabel(agentLabel)}
        className={`flex min-h-0 flex-1 flex-col overflow-hidden bg-surface ${isDesktop ? "" : "content-fade"}`}
      >
        {desktopHeader}
        {bodyAndComposer}
      </section>
    );
  }

  const floatingStyle: CSSProperties = {
    width: `${layout.width}px`,
    height: `${layout.height}px`,
  };

  return (
    <>
      {pillPresence.mounted ? (
        <div
          data-chat-pill
          data-phase={pillPresence.phase}
          data-closing={pillClosing ? "true" : undefined}
          inert={pillClosing || undefined}
          className={`chat-pill-anim ${
            pillClosing ? "pointer-events-none" : "pointer-events-auto"
          } absolute z-30 flex items-center gap-[4px] rounded-lg border border-edge bg-surface/95 p-[4px] shadow-popover backdrop-blur ${
            current.narrowDesktopMap ? "right-[12px] bottom-[12px]" : "right-[16px] bottom-[16px]"
          }`}
        >
          <button
            type="button"
            className="pressable inline-flex items-center gap-[8px] rounded-md px-[10px] py-[6px] text-[min(0.8125rem,16px)] font-medium text-ink-primary hover:bg-surface-elevated touch:min-h-[44px]"
            onClick={() => openComposer()}
          >
            {displayPill.kind === "streaming" ? (
              <span
                aria-hidden
                className="size-[8px] shrink-0 animate-pulse rounded-full bg-ink-primary motion-reduce:animate-none"
              />
            ) : displayPill.kind === "error" ? (
              <span aria-hidden className="size-[8px] shrink-0 rounded-[2px] bg-signal-error" />
            ) : displayPill.kind === "reply" ? (
              <span aria-hidden className="size-[8px] shrink-0 rounded-full bg-ink-primary" />
            ) : (
              <MessageSquare size={14} aria-hidden className="shrink-0 text-ink-secondary" />
            )}
            <span>{displayPill.label}</span>
          </button>
          <IconButton
            label="Close chat"
            side="top"
            size="sm"
            onClick={() => {
              close();
              focusSoon(CHAT_TOGGLE);
            }}
          >
            <X size={14} aria-hidden />
          </IconButton>
        </div>
      ) : null}

      {panelPresence.mounted ? (
        <section
          ref={panelRef}
          data-chat-panel
          data-chat-mode="floating"
          data-phase={panelPresence.phase}
          data-closing={panelClosing ? "true" : undefined}
          data-size-animate={chatSizeAnimating ? "true" : undefined}
          inert={panelClosing || undefined}
          aria-label={chatToggleLabel(agentLabel)}
          style={floatingStyle}
          onTransitionEnd={(event) => {
            if (
              event.target === event.currentTarget &&
              (event.propertyName === "width" || event.propertyName === "height")
            ) {
              chatSizeSettled();
            }
          }}
          className={`chat-panel-anim ${
            panelClosing ? "pointer-events-none" : "pointer-events-auto"
          } absolute z-30 flex flex-col ${
            layout.narrowDesktopMap || layout.shortDesktopMap
              ? "right-[12px] bottom-[12px]"
              : "right-[16px] bottom-[16px]"
          }`}
        >
          {/* Floating resize handles sit outside the rounded clip so edges and corner stay reachable. */}
          {showWidthHandle ? (
            <div
              role="separator"
              aria-orientation="vertical"
              aria-label="Resize chat width"
              aria-valuemin={layout.minW}
              aria-valuemax={layout.maxW}
              aria-valuenow={layout.width}
              tabIndex={0}
              title="Drag to resize width. Double-click to switch between compact and wide."
              className="group absolute inset-y-2 -left-1 z-20 w-2.5 cursor-ew-resize touch-none focus-visible:outline-none"
              onPointerDown={startResize("left")}
              onPointerMove={moveResize}
              onPointerUp={endResize}
              onPointerCancel={endResize}
              onDoubleClick={() =>
                setChatPanelSize(
                  {
                    width:
                      layout.width >= 500 ? Math.min(layout.maxW, 410) : Math.min(layout.maxW, 560),
                    height: layout.height,
                  },
                  { animate: true },
                )
              }
              onKeyDown={onWidthSeparatorKey}
            >
              <span className="absolute inset-y-2 left-1 w-px rounded-full bg-transparent transition-[width,background-color] duration-(--dur-base) group-hover:bg-control-edge group-focus-visible:w-[3px] group-focus-visible:bg-ink-primary group-active:w-[2px] group-active:bg-ink-primary" />
            </div>
          ) : null}
          {showHeightHandle ? (
            <div
              role="separator"
              aria-orientation="horizontal"
              aria-label="Resize chat height"
              aria-valuemin={layout.minH}
              aria-valuemax={layout.maxH}
              aria-valuenow={layout.height}
              tabIndex={0}
              title="Drag to resize height. Double-click to switch between compact and tall."
              className="group absolute inset-x-2 -top-1 z-20 h-2.5 cursor-ns-resize touch-none focus-visible:outline-none"
              onPointerDown={startResize("top")}
              onPointerMove={moveResize}
              onPointerUp={endResize}
              onPointerCancel={endResize}
              onDoubleClick={() =>
                setChatPanelSize(
                  {
                    width: layout.width,
                    height:
                      layout.height >= 600
                        ? Math.min(layout.maxH, 520)
                        : Math.min(layout.maxH, 680),
                  },
                  { animate: true },
                )
              }
              onKeyDown={onHeightSeparatorKey}
            >
              <span className="absolute inset-x-2 top-1 h-px rounded-full bg-transparent transition-[height,background-color] duration-(--dur-base) group-hover:bg-control-edge group-focus-visible:h-[3px] group-focus-visible:bg-ink-primary group-active:h-[2px] group-active:bg-ink-primary" />
            </div>
          ) : null}
          {showCornerHandle ? (
            <div
              aria-hidden
              className="group absolute -top-[4px] -left-[4px] z-20 size-[16px] cursor-nwse-resize touch-none"
              onPointerDown={startResize("corner")}
              onPointerMove={moveResize}
              onPointerUp={endResize}
              onPointerCancel={endResize}
            >
              <span className="pointer-events-none absolute top-[5px] left-[5px] size-[8px] rounded-tl-[4px] border-t-[1.5px] border-l-[1.5px] border-control-edge transition-colors duration-(--dur-base) group-hover:border-ink-primary" />
            </div>
          ) : null}

          <div className="flex min-h-0 flex-1 flex-col overflow-hidden rounded-xl border border-edge bg-surface shadow-dialog">
            {desktopHeader}
            {bodyAndComposer}
          </div>
        </section>
      ) : null}
    </>
  );
}
