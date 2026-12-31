import { useReactFlow } from "@xyflow/react";
import { Filter, Maximize, MessageSquare, Minus, Plus, Search, Settings2 } from "lucide-react";
import type { ReactNode } from "react";
import { chatToggleLabel, useChatAgent } from "../../shared/state/chatAgent.ts";
import { chatStreamingPhase, useChatStore } from "../../shared/state/chatStore.ts";
import { useUi } from "../../shared/state/ui.ts";
import { IconButton } from "../../shared/ui/Button.tsx";
import { LiveStatusButton } from "../../shared/ui/LiveStatus.tsx";
import { LensMenu, ThemeMenu } from "../../shared/ui/PanelMenus.tsx";
import { trackHorizontalOverflow } from "../../shared/ui/ScrollBox.tsx";
import { Tip } from "../../shared/ui/Tip.tsx";
import { countProblems, isEmptyAtlas, type AtlasIndex } from "../../shared/utils/atlasIndex.ts";
import type { ChatLayout } from "../../shared/utils/chatLayout.ts";
import { DUR_MID, easeOutSoft, motionMs } from "../../shared/utils/motion.ts";
import { noteManualCameraMove } from "./hoverGuard.ts";
import { MapKey } from "./MapKey.tsx";

/**
 * Clipped 2 px past its left edge, which hides the hairline of a run that starts a wrapped row and
 * clears the first button's focus ring.
 */
const PILL =
  "map-controls flex max-w-full flex-wrap items-center gap-x-[13px] gap-y-[2px] rounded-lg border border-hairline bg-surface/90 p-[3px] backdrop-blur [clip-path:inset(-8px_-8px_-8px_-2px)]";

/** Controls that wrap together, with a hairline centred in the gap before them. */
const RUN =
  "relative flex items-center gap-[2px] before:absolute before:top-1/2 before:-left-[7px] before:h-[20px] before:w-px before:-translate-y-1/2 before:bg-hairline first:before:hidden";

/** On touch, where a pinch zooms too, these give way before both pills would need a second row. */
const ZOOM = "contents [@media(pointer:coarse)]:@max-[540px]/map:hidden";

export function GraphControls({
  index,
  stale,
  chatLayout,
  panelExpanded,
  workspaceMenu,
}: {
  index: AtlasIndex;
  stale: boolean;
  chatLayout: ChatLayout;
  panelExpanded: boolean;
  workspaceMenu: ReactNode;
}) {
  const flow = useReactFlow();
  const requestFit = useUi((state) => state.requestFit);
  const problemsActive = useUi((state) => state.mapFocus?.kind === "problems");
  const setProblemsFocus = useUi((state) => state.setProblemsFocus);
  const setPaletteOpen = useUi((state) => state.setPaletteOpen);
  const chatOpen = useUi((state) => state.chatOpen);
  const chatMinimized = useUi((state) => state.chatMinimized);
  const chatVisible = chatOpen && !chatMinimized;
  const chatStreaming = useChatStore((state) =>
    state.messages.some((message) => message.state === "streaming"),
  );
  const chatStreamingStatus = useChatStore(
    (state) =>
      state.messages.find((message) => message.state === "streaming")?.status?.text ?? null,
  );
  const chatUnread = useChatStore((state) => state.unreadStatus);
  const chatFailed = useChatStore((state) => {
    const last = state.messages.at(-1);
    return last?.role === "assistant" && last.state === "error";
  });
  const chatHasError = chatUnread === "error" || chatFailed;
  const agent = useChatAgent((state) => state.label);
  const chatLabel = chatToggleLabel(agent);
  const chatTip =
    chatOpen && chatMinimized
      ? chatStreaming
        ? `${chatLabel} (${chatStreamingPhase(chatStreamingStatus).toLowerCase()})`
        : chatHasError
          ? `${chatLabel} (failed)`
          : chatUnread === "reply"
            ? `${chatLabel} (reply ready)`
            : agent
              ? `Resume chat with ${agent}`
              : "Resume chat"
      : chatLabel;
  const chatFillsMap =
    chatVisible && chatLayout.presentation === "floating" && chatLayout.shortDesktopMap;
  const problems = countProblems(index);
  const hasNodes = !isEmptyAtlas(index.atlas.nodes);
  const hasProviders = index.atlas.nodes.some((node) => node.kind === "provider");

  return (
    <div data-map-toolbar className="flex max-w-full flex-wrap items-start justify-start gap-[8px]">
      <div
        ref={trackHorizontalOverflow}
        className={`${PILL} scroll-fade-mask-x max-md:[@media(max-height:499px)]:flex-nowrap max-md:[@media(max-height:499px)]:overflow-x-auto max-md:[@media(max-height:499px)]:[scrollbar-width:none] max-md:[@media(max-height:499px)]:[&::-webkit-scrollbar]:hidden`}
        data-map-pill="global"
        onFocus={(event) => {
          if (window.innerHeight < 500 && event.target instanceof HTMLElement) {
            event.target.scrollIntoView({ block: "nearest", inline: "nearest" });
          }
        }}
      >
        {workspaceMenu ? <span className={RUN}>{workspaceMenu}</span> : null}
        <span className={RUN}>
          {hasNodes ? (
            <IconButton
              label="Search skills, file contents and findings"
              keys="Ctrl K"
              side="bottom"
              aria-keyshortcuts="Control+K"
              onClick={() => setPaletteOpen(true)}
            >
              <Search size={16} aria-hidden />
            </IconButton>
          ) : null}
          <Tip label={chatTip} keys="Ctrl I" side="bottom">
            <button
              type="button"
              data-chat-toggle
              aria-label={chatLabel}
              aria-pressed={chatVisible}
              aria-keyshortcuts="Control+I"
              className={`pressable relative inline-flex shrink-0 items-center justify-center rounded-md ${
                chatVisible
                  ? "bg-ink-primary text-canvas hover:opacity-88"
                  : "text-ink-secondary hover:bg-surface-elevated hover:text-ink-primary"
              }`}
              onClick={() => {
                if (chatVisible) {
                  useChatStore.getState().dismiss();
                } else {
                  useChatStore.getState().openComposer();
                }
              }}
            >
              <MessageSquare size={15} aria-hidden />
              {chatOpen &&
              chatMinimized &&
              (chatStreaming || chatHasError || chatUnread === "reply") ? (
                <span
                  aria-hidden
                  data-chat-toolbar-dot
                  className={`absolute top-[6px] right-[6px] size-[6px] ${
                    chatStreaming
                      ? "animate-pulse rounded-full bg-ink-primary motion-reduce:animate-none"
                      : chatHasError
                        ? "rounded-[1.5px] bg-signal-error"
                        : "rounded-full bg-ink-primary"
                  }`}
                />
              ) : null}
            </button>
          </Tip>
        </span>
        {hasProviders || problems > 0 ? (
          <span className={RUN}>
            <LensMenu index={index} />
            {problems > 0 ? (
              <>
                <Tip
                  label={
                    problemsActive
                      ? "Highlighting errors and warnings on the map. Click to show everything."
                      : "Dims everything without errors or warnings on the map"
                  }
                  side="bottom"
                >
                  <button
                    type="button"
                    aria-label="Highlight on map"
                    aria-pressed={problemsActive}
                    aria-describedby="highlight-map-hint"
                    className={`pressable inline-flex shrink-0 items-center justify-center rounded-md ${
                      problemsActive
                        ? "bg-ink-primary text-canvas hover:opacity-88"
                        : "text-ink-secondary hover:bg-surface-elevated hover:text-ink-primary"
                    }`}
                    onClick={() => setProblemsFocus(!problemsActive)}
                  >
                    <Filter size={14} aria-hidden />
                  </button>
                </Tip>
                <span id="highlight-map-hint" hidden>
                  Dims everything without errors or warnings on the map.
                </span>
              </>
            ) : null}
          </span>
        ) : null}
        <span className={RUN}>
          <LiveStatusButton index={index} stale={stale} />
          <IconButton
            label="Preferences"
            keys="Ctrl ,"
            side="bottom"
            aria-keyshortcuts="Control+,"
            data-preferences-opener
            onClick={() => useUi.getState().openPreferences()}
          >
            <Settings2 size={15} aria-hidden />
          </IconButton>
          <ThemeMenu />
        </span>
      </div>
      {chatFillsMap || !hasNodes ? null : (
        <div className={`${PILL} ${panelExpanded ? "max-md:hidden" : ""}`} data-map-pill="zoom">
          <span className={RUN}>
            <span className={ZOOM}>
              <IconButton
                label="Zoom out"
                side="bottom"
                onClick={() => {
                  noteManualCameraMove();
                  void flow.zoomOut({
                    duration: motionMs(DUR_MID),
                    ease: easeOutSoft,
                    interpolate: "linear",
                  });
                }}
              >
                <Minus size={16} aria-hidden />
              </IconButton>
              <IconButton
                label="Zoom in"
                side="bottom"
                onClick={() => {
                  noteManualCameraMove();
                  void flow.zoomIn({
                    duration: motionMs(DUR_MID),
                    ease: easeOutSoft,
                    interpolate: "linear",
                  });
                }}
              >
                <Plus size={16} aria-hidden />
              </IconButton>
            </span>
            <IconButton
              label="Fit the whole map"
              keys="F"
              side="bottom"
              onClick={() => {
                noteManualCameraMove();
                requestFit();
              }}
            >
              <Maximize size={14} aria-hidden />
            </IconButton>
          </span>
          <span className={RUN}>
            <MapKey />
          </span>
        </div>
      )}
    </div>
  );
}
