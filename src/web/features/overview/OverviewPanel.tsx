import { Check, Copy } from "lucide-react";
import type { Finding } from "../../../shared/atlas.ts";
import { useRescanMutation } from "../../shared/api/queries.ts";
import { useChatAgent } from "../../shared/state/chatAgent.ts";
import { useChatStore } from "../../shared/state/chatStore.ts";
import { useUi, type FindingFilter } from "../../shared/state/ui.ts";
import { Button } from "../../shared/ui/Button.tsx";
import { useCopy } from "../../shared/ui/CopyButton.tsx";
import { SeverityMark } from "../../shared/ui/Marks.tsx";
import { PathText } from "../../shared/ui/PathText.tsx";
import { Tip } from "../../shared/ui/Tip.tsx";
import { countBySeverity, type AtlasIndex } from "../../shared/utils/atlasIndex.ts";
import { CHAT_SETUP_PROMPT } from "../../shared/utils/chatPrompt.ts";
import { copySummaryForChat } from "../../shared/utils/clipboard.ts";
import { firstSkillsFolder, plural, PROVIDER_LABEL } from "../../shared/utils/format.ts";
import {
  effectiveFilter,
  orderedSummaryFindings,
  SEVERITIES,
  summaryFindings,
} from "../../shared/utils/ledger.ts";
import { looseWhenTall } from "../../shared/utils/sticky.ts";
import { SetupLedger } from "./SetupLedger.tsx";

const FILTER_LABEL = { error: "Errors", warning: "Warnings", info: "Notes" } as const;
const FILTER_NOUN: Record<FindingFilter, string> = {
  all: "finding",
  error: "error",
  warning: "warning",
  info: "note",
};

function SummaryCopyButton({
  index,
  shown,
  filter,
}: {
  index: AtlasIndex;
  shown: readonly Finding[];
  filter: FindingFilter;
}) {
  const scope = plural(shown.length, FILTER_NOUN[filter]);
  const { copied, copy } = useCopy(
    () => "",
    (onCopied) => copySummaryForChat(index, shown, filter, onCopied),
  );
  return (
    <Tip label={copied ? `Copied ${scope}` : `Copy ${scope} for chat`} keys="C" side="bottom">
      <button
        type="button"
        data-copy-summary
        aria-label={`Copy ${scope} for chat`}
        className="pressable ml-auto inline-flex min-h-[min(1.75rem,40px)] shrink-0 items-center justify-center gap-1.5 rounded-md border border-control-edge bg-canvas px-2 text-[0.78125rem] font-medium whitespace-nowrap text-ink-secondary hover:border-ink-primary hover:bg-surface-elevated hover:text-ink-primary touch:min-h-[44px] touch:px-2 @max-[430px]:px-1.5"
        onClick={copy}
      >
        {copied ? (
          <Check key="done" size={13} className="pop shrink-0" aria-hidden />
        ) : (
          <Copy key="idle" size={13} className="shrink-0" aria-hidden />
        )}
        <span className="inline-grid place-items-center @max-[410px]:hidden">
          <span
            className={`cap-box col-start-1 row-start-1 tabular-nums transition-opacity duration-(--dur-base) ${copied ? "opacity-0" : "opacity-100"}`}
            aria-hidden={copied}
          >
            Copy {shown.length}
          </span>
          <span
            className={`cap-box col-start-1 row-start-1 transition-opacity duration-(--dur-base) ${copied ? "opacity-100" : "opacity-0"}`}
            aria-hidden={!copied}
          >
            Copied
          </span>
        </span>
      </button>
    </Tip>
  );
}

function shortenHome(raw: string, home: string): string {
  const normRaw = raw.replaceAll("\\", "/");
  const normHome = home.replaceAll("\\", "/").replace(/\/+$/, "");
  if (normRaw.toLowerCase().startsWith(`${normHome.toLowerCase()}/`)) {
    return `~/${normRaw.slice(normHome.length + 1)}`;
  }
  return raw;
}

/** Shown when the scan found providers/files but no skills yet. */
function NoSkills({ index }: { index: AtlasIndex }) {
  const rescan = useRescanMutation();
  const openPreferences = useUi((state) => state.openPreferences);
  const agent = useChatAgent((state) => state.label);
  const providers = index.atlas.nodes
    .filter((node) => node.kind === "provider")
    .map((node) => PROVIDER_LABEL[node.provider]);
  const lookedIn = shortenHome(firstSkillsFolder(index.atlas), index.atlas.home);
  return (
    <div role="status" className="space-y-2">
      <p className="text-[0.875rem] leading-relaxed text-ink-secondary">
        Skill Atlas maps what your AI agents know and can use.{" "}
        {providers.length > 0 ? `${providers.join(", ")} mapped, with no ` : "No "}
        skills found in <PathText path={lookedIn} /> yet.
      </p>
      {/* Desktop map banner already carries Add folder / Ask agent / Where we looked; show actions here only on phones. */}
      <div className="flex flex-wrap gap-2 md:hidden">
        <Button data-preferences-opener onClick={() => openPreferences("looks")}>
          Add folder…
        </Button>
        <Button onClick={() => useChatStore.getState().openComposer(CHAT_SETUP_PROMPT)}>
          {agent ? `Ask ${agent} to set this up` : "Ask an agent to set this up"}
        </Button>
        <Button
          variant="ghost"
          aria-disabled={rescan.isPending}
          onClick={() => {
            if (!rescan.isPending) rescan.mutate();
          }}
        >
          {rescan.isPending ? "Scanning…" : "Scan again"}
        </Button>
      </div>
    </div>
  );
}

function ConfigProblemNotice({ index }: { index: AtlasIndex }) {
  const openPreferences = useUi((state) => state.openPreferences);
  const error = index.atlas.configError;
  if (!error) return null;
  const newer = error.status === "unsupported";
  return (
    <div
      role="alert"
      data-summary-config-error
      className="flex items-center justify-between gap-2.5 rounded-lg border border-edge bg-surface px-3 py-2 text-[0.8125rem]"
    >
      <span className="flex min-w-0 flex-1 items-start gap-2">
        <SeverityMark
          severity={newer ? "warning" : "error"}
          onCap="text-[0.8125rem] leading-snug"
        />
        <span className="min-w-0 leading-snug text-ink-primary">
          {newer
            ? error.usingDefaults
              ? "config.json was made by a newer Skill Atlas. Using defaults."
              : "config.json was made by a newer Skill Atlas. Using the last working copy."
            : error.usingDefaults
              ? "config.json has an error. Using defaults."
              : "config.json has an error. Using the last working copy."}
        </span>
      </span>
      <Button data-preferences-opener onClick={() => openPreferences()}>
        Review
      </Button>
    </div>
  );
}

function DamagedData({ folder }: { folder: string }) {
  return (
    <div role="alert" className="flex gap-2.5 rounded-lg border border-edge bg-surface px-3 py-2.5">
      <SeverityMark severity="error" onCap="text-[0.875rem] leading-snug" />
      <div className="min-w-0">
        <h3 className="text-[0.875rem] leading-snug font-medium text-ink-primary">
          Your saved dismissals could not be read
        </h3>
        <p className="mt-0.5 text-[0.84375rem] leading-snug text-ink-secondary">
          Dismissed findings start empty. The old file was not deleted: it is in{" "}
          <PathText path={folder} />. This message goes away when the server restarts.
        </p>
      </div>
    </div>
  );
}

/** One line on how the setup stands, for when there is no choice of severities to offer. */
function healthLine(index: AtlasIndex, counts: ReturnType<typeof countBySeverity>): string {
  if (index.atlas.nodes.length === 0) {
    return "Nothing checked yet. Findings appear here once Skill Atlas maps a folder.";
  }
  if (counts.error > 0) return `${plural(counts.error, "error")} open.`;
  if (counts.warning > 0) return `${plural(counts.warning, "warning")} open.`;
  if (counts.info > 0) return `No errors or warnings. ${plural(counts.info, "note")} open.`;
  return index.atlas.nodes.some((node) => node.kind === "skill")
    ? "No open findings."
    : "No skills to check yet.";
}

export function OverviewPanel({ index }: { index: AtlasIndex }) {
  const filter = useUi((state) => state.findingFilter);
  const setFilter = useUi((state) => state.setFindingFilter);

  const { nodes } = index.atlas;
  const findings = summaryFindings(index.atlas);
  const counts = countBySeverity(findings.filter((finding) => !finding.dismissed));
  const levels = SEVERITIES.filter((severity) => counts[severity] > 0);
  const activeFilter = effectiveFilter(findings, filter);
  const shown = orderedSummaryFindings(index.nodes, findings, filter);
  const copyScopeKey = `${activeFilter}:${shown.length}`;
  const filters: { id: FindingFilter; label: string; count: number }[] = [
    { id: "all", label: "All", count: counts.error + counts.warning + counts.info },
    ...levels.map((id) => ({ id, label: FILTER_LABEL[id], count: counts[id] })),
  ];
  const noSkills = nodes.length > 0 && !nodes.some((node) => node.kind === "skill");
  const hasConfigError = Boolean(index.atlas.configError);

  return (
    <div
      className="@container"
      ref={(element) => {
        const aside = element?.closest("aside");
        if (aside) aside.scrollTop = useUi.getState().summaryScroll;
      }}
    >
      <h2 id="summary-title" tabIndex={-1} className="sr-only">
        Audit summary
      </h2>
      {index.atlas.damagedCopy !== null || hasConfigError || noSkills ? (
        <div className="flex shrink-0 flex-col gap-3 border-b border-hairline px-[18px] py-4">
          {index.atlas.damagedCopy ? <DamagedData folder={index.atlas.damagedCopy} /> : null}
          {hasConfigError ? <ConfigProblemNotice index={index} /> : null}
          {noSkills ? <NoSkills index={index} /> : null}
        </div>
      ) : null}

      <section aria-labelledby="findings-title">
        <div
          data-sticky
          ref={looseWhenTall}
          className="sticky top-0 z-[15] border-b border-hairline bg-canvas data-[loose]:static"
        >
          <div className="flex items-center pt-3 pr-[18px] pl-[18px] max-md:contents">
            <h2
              id="findings-title"
              tabIndex={-1}
              className="mr-auto min-w-0 font-display text-[1rem] leading-snug font-semibold text-ink-primary max-md:sr-only"
            >
              Your setup
            </h2>
          </div>
          {levels.length >= 2 ? (
            <div className="flex items-start gap-1.5 px-2.5 pt-2 pb-2.5 @max-[430px]:gap-1 @max-[430px]:px-2">
              <div
                className="flex min-w-0 flex-1 flex-wrap gap-1 @max-[430px]:gap-0.5"
                role="group"
                aria-label="Show findings of"
              >
                {filters.map((item) => (
                  <button
                    key={item.id}
                    type="button"
                    aria-pressed={activeFilter === item.id}
                    className="pressable inline-flex min-h-[min(1.75rem,40px)] items-center gap-1 rounded-md border border-transparent px-2 text-[0.8125rem] text-ink-muted hover:text-ink-primary touch:min-h-[44px] @max-[430px]:px-1.5 aria-pressed:border-control-edge aria-pressed:bg-surface-elevated aria-pressed:font-medium aria-pressed:text-ink-primary"
                    onClick={() => setFilter(item.id)}
                  >
                    {item.id === "all" ? null : <SeverityMark severity={item.id} silent />}
                    <span className="cap-box">
                      {item.label} <span className="tabular-nums">{item.count}</span>
                    </span>
                  </button>
                ))}
              </div>
              {shown.length > 0 ? (
                <SummaryCopyButton
                  key={copyScopeKey}
                  index={index}
                  shown={shown}
                  filter={activeFilter}
                />
              ) : null}
            </div>
          ) : (
            <div className="flex items-center gap-2 pt-1 pr-2.5 pb-3 pl-[18px] max-md:pt-2.5">
              <p
                role="status"
                className="min-w-0 flex-1 text-[0.84375rem] leading-snug text-ink-muted"
              >
                {healthLine(index, counts)}
              </p>
              {shown.length > 0 ? (
                <SummaryCopyButton
                  key={copyScopeKey}
                  index={index}
                  shown={shown}
                  filter={activeFilter}
                />
              ) : null}
            </div>
          )}
        </div>
        <SetupLedger index={index} />
      </section>
    </div>
  );
}
