import { Tabs } from "@base-ui/react/tabs";
import {
  ArrowLeft,
  ChevronsDown,
  ChevronsUp,
  MessageSquare,
  MessageSquareText,
  SquarePen,
  X,
} from "lucide-react";
import { useRef } from "react";
import type { AtlasNode } from "../../shared/atlas.ts";
import { chatStreamingPhase, useChatStore } from "../shared/state/chatStore.ts";
import { useUi } from "../shared/state/ui.ts";
import { IconButton } from "../shared/ui/Button.tsx";
import { CopyIconButton } from "../shared/ui/CopyButton.tsx";
import { NodeIcon } from "../shared/ui/Marks.tsx";
import { trackHorizontalOverflow } from "../shared/ui/ScrollBox.tsx";
import type { AtlasIndex } from "../shared/utils/atlasIndex.ts";
import { findingsPrompt } from "../shared/utils/chatPrompt.ts";
import { copyNodeForChat } from "../shared/utils/clipboard.ts";
import { closeDetails, focusInspector } from "../shared/utils/focus.ts";
import { orderedSummaryFindings } from "../shared/utils/ledger.ts";

const TAB_BASE =
  "pressable relative flex min-h-[44px] min-w-[44px] items-center gap-[6px] px-[4px] text-[0.84375rem] leading-tight whitespace-nowrap text-ink-muted hover:text-ink-primary data-[active]:font-medium data-[active]:text-ink-primary focus-visible:outline-offset-[-2px]";

/**
 * Unified mobile sheet header bar (< 768 px): owns the item/summary title tab beside `Chat` plus
 * contextual actions (`Back`, `Copy for chat`, `Close`, `New chat`, and sheet expand/collapse) in
 * one pinned 44 px bar so Inspector and Summary never repeat a second title row below it.
 */
export function MobileSheetHeader({
  index,
  selected,
  expanded,
  onToggleExpanded,
}: {
  index: AtlasIndex;
  selected: AtlasNode | undefined;
  expanded: boolean;
  onToggleExpanded: () => void;
}) {
  const chatOpen = useUi((state) => state.chatOpen);
  const chatMinimized = useUi((state) => state.chatMinimized);
  const backEntry = useUi((state) => state.backStack.at(-1) ?? null);
  const goBack = useUi((state) => state.goBack);
  const findingFilter = useUi((state) => state.findingFilter);
  const messages = useChatStore((state) => state.messages);
  const unreadStatus = useChatStore((state) => state.unreadStatus);
  const openComposer = useChatStore((state) => state.openComposer);
  const clear = useChatStore((state) => state.clear);
  const dismiss = useChatStore((state) => state.dismiss);

  const pointerActivatingRef = useRef(false);

  const mobileChatActive = chatOpen && !chatMinimized;
  const streamingMsg = messages.find((message) => message.state === "streaming");
  const streaming = streamingMsg !== undefined;
  const lastMsg = messages.at(-1);
  const lastFailed = lastMsg?.role === "assistant" && lastMsg.state === "error";
  const showError = !mobileChatActive && (unreadStatus === "error" || lastFailed);
  const showUnreadReply = !mobileChatActive && unreadStatus === "reply";
  const userTurns = messages.filter((message) => message.role === "user").length;
  const showBack = !mobileChatActive && selected !== undefined && backEntry !== null;
  const shownFindings =
    !mobileChatActive && selected === undefined
      ? orderedSummaryFindings(index.nodes, index.atlas.findings, findingFilter)
      : [];
  const showCopy = !mobileChatActive && (selected !== undefined || shownFindings.length > 0);
  const showClose = !mobileChatActive && selected !== undefined;

  const markPointer = () => {
    pointerActivatingRef.current = true;
  };
  const markKeyboard = () => {
    pointerActivatingRef.current = false;
  };

  return (
    <div
      className={`flex min-h-[44px] shrink-0 items-center border-b border-hairline bg-canvas pr-[2px] md:hidden ${showBack ? "pl-[2px]" : "pl-[12px]"}`}
    >
      {showBack && backEntry ? (
        <IconButton
          label={`Back to ${backEntry.label}`}
          side="bottom"
          size="sm"
          className="shrink-0"
          onClick={() => {
            goBack();
            focusInspector({ preserveScroll: true });
          }}
        >
          <ArrowLeft size={15} aria-hidden />
        </IconButton>
      ) : null}
      <Tabs.Root
        className="flex min-w-0 flex-1"
        value={mobileChatActive ? "chat" : "panel"}
        onValueChange={(value, details) => {
          const byPointer =
            pointerActivatingRef.current ||
            (details.event instanceof MouseEvent && details.event.detail > 0);
          pointerActivatingRef.current = false;
          if (value === "chat") {
            openComposer(undefined, { focus: byPointer });
          } else if (value === "panel") {
            dismiss();
          }
        }}
      >
        <Tabs.List
          data-sheet-tabs
          aria-label="Sheet view"
          activateOnFocus
          ref={trackHorizontalOverflow}
          className="scroll-fade-mask-x scroll-none relative flex min-w-0 flex-1 flex-nowrap items-stretch gap-x-[8px] overflow-x-auto overflow-y-hidden pr-[2px]"
        >
          <Tabs.Tab
            id="sheet-tab-panel"
            value="panel"
            data-sheet-tab="panel"
            aria-controls={mobileChatActive ? undefined : "sheet-tabpanel"}
            title={selected?.name}
            className={`${TAB_BASE} max-w-[14rem] shrink`}
            onPointerDown={markPointer}
            onKeyDown={markKeyboard}
          >
            {selected ? (
              <>
                <NodeIcon node={selected} size={13} className="shrink-0" />
                <span className="truncate">{selected.name}</span>
              </>
            ) : (
              "Findings"
            )}
          </Tabs.Tab>
          <Tabs.Tab
            id="sheet-tab-chat"
            value="chat"
            data-sheet-tab="chat"
            aria-controls={mobileChatActive ? "sheet-tabpanel" : undefined}
            className={`${TAB_BASE} shrink-0`}
            onPointerDown={markPointer}
            onKeyDown={markKeyboard}
          >
            {streaming ? (
              <span
                aria-hidden
                data-sheet-chat-indicator="streaming"
                className="size-2 shrink-0 animate-pulse rounded-full bg-ink-primary motion-reduce:animate-none"
              />
            ) : showError ? (
              <span
                aria-hidden
                data-sheet-chat-indicator="error"
                className="size-2 shrink-0 rounded-[2px] bg-signal-error"
              />
            ) : showUnreadReply ? (
              <span
                aria-hidden
                data-sheet-chat-indicator="unread"
                className="size-2 shrink-0 rounded-full bg-ink-primary"
              />
            ) : (
              <MessageSquare size={13} aria-hidden className="shrink-0" />
            )}
            <span>Chat</span>
            {userTurns > 0 ? (
              <span className="font-normal text-ink-muted tabular-nums">{userTurns}</span>
            ) : null}
            {!mobileChatActive && streaming ? (
              <span className="sr-only">
                {" "}
                ({chatStreamingPhase(streamingMsg?.status?.text).replace("…", "").toLowerCase()})
              </span>
            ) : showError ? (
              <span className="sr-only"> (failed)</span>
            ) : showUnreadReply ? (
              <span className="sr-only"> (reply ready)</span>
            ) : null}
          </Tabs.Tab>
          <Tabs.Indicator className="absolute bottom-0 left-0 h-px w-(--active-tab-width) translate-x-(--active-tab-left) bg-ink-primary transition-[translate,width] duration-(--dur-mid) ease-out-soft" />
        </Tabs.List>
      </Tabs.Root>

      <div className="flex shrink-0 items-center gap-0 pl-[2px]">
        {mobileChatActive && messages.length > 0 ? (
          <IconButton label="New chat" side="bottom" size="sm" onClick={() => clear()}>
            <SquarePen size={14} aria-hidden />
          </IconButton>
        ) : null}
        {showCopy ? (
          <CopyIconButton
            key={selected ? selected.id : "summary"}
            label="Copy for chat"
            doneLabel="Copied for chat"
            side="bottom"
            icon={<MessageSquareText size={14} aria-hidden />}
            getText={() => (selected ? "" : findingsPrompt(index, shownFindings))}
            {...(selected
              ? { runCopy: (onCopied) => copyNodeForChat(index, selected, onCopied) }
              : {})}
          />
        ) : null}
        {showClose ? (
          <IconButton label="Close" side="bottom" size="sm" onClick={closeDetails}>
            <X size={16} aria-hidden />
          </IconButton>
        ) : null}
        <IconButton
          data-sheet-toggle
          label={expanded ? "Show more of the map" : "Show more of the panel"}
          side="bottom"
          size="sm"
          aria-expanded={expanded}
          onClick={onToggleExpanded}
        >
          {expanded ? <ChevronsDown size={15} aria-hidden /> : <ChevronsUp size={15} aria-hidden />}
        </IconButton>
      </div>
    </div>
  );
}
