import { Check, SlidersHorizontal } from "lucide-react";
import { useState } from "react";
import { create } from "zustand";
import type { ChatAction } from "../../../shared/atlas.ts";
import { applyProposal, revertConfig } from "../../shared/api/config.ts";
import { Button } from "../../shared/ui/Button.tsx";
import { Fold } from "../../shared/ui/Fold.tsx";
import { focusSoon } from "../../shared/utils/focus.ts";
import { plural } from "../../shared/utils/format.ts";

type Proposal = Extract<ChatAction, { type: "propose_config" }>;
type ProposalState =
  | "pending"
  | "applying"
  | "applied"
  | "unchanged"
  | "reverted"
  | "dismissed"
  | "stale"
  | "expired";

/** Kept apart from the transcript, so a card keeps its state when Chat docks, floats or reopens. */
const useProposals = create<{
  states: Record<string, ProposalState>;
  /** The config each applied proposal left behind, which is the only one its Revert may undo. */
  appliedEtags: Record<string, string>;
  set: (id: string, state: ProposalState) => void;
  applied: (id: string, etag: string) => void;
}>()((set) => ({
  states: {},
  appliedEtags: {},
  set: (id, state) => set((prev) => ({ states: { ...prev.states, [id]: state } })),
  applied: (id, etag) =>
    set((prev) => ({
      states: { ...prev.states, [id]: "applied" },
      appliedEtags: { ...prev.appliedEtags, [id]: etag },
    })),
}));

const HEADER: Record<ProposalState, (count: string) => string> = {
  pending: (count) => `Config change · ${count}`,
  applying: (count) => `Config change · ${count}`,
  applied: (count) => `Applied · ${count}`,
  unchanged: () => "Already in config.json",
  reverted: () => "Reverted",
  dismissed: () => "Config change dismissed",
  stale: () => "Config changed since this was proposed",
  expired: () => "This proposal expired",
};

/**
 * A config change the Chat agent proposed. Nothing is written until Apply, and Undo or Revert
 * puts the previous config back.
 */
export function ProposalCard({ proposal }: { proposal: Proposal }) {
  const state = useProposals((store) => store.states[proposal.proposalId] ?? "pending");
  const appliedEtag = useProposals((store) => store.appliedEtags[proposal.proposalId]);
  const setState = useProposals((store) => store.set);
  const setApplied = useProposals((store) => store.applied);
  const [error, setError] = useState<string | null>(null);
  const [reverting, setReverting] = useState(false);
  const id = proposal.proposalId;
  const count = plural(proposal.changes.length, "change");

  const apply = () => {
    if (state === "applying") return;
    setError(null);
    setState(id, "applying");
    const onUndone = () => {
      setError(null);
      setState(id, "reverted");
    };
    void applyProposal(proposal, `Applied ${count}`, onUndone).then((result) => {
      if (result.ok) {
        const card = `[data-proposal-card="${CSS.escape(id)}"]`;
        if (result.etag === null) {
          setState(id, "unchanged");
          focusSoon(`${card} [data-proposal-status]`);
          return;
        }
        setApplied(id, result.etag);
        // Revert takes Apply's place, so a keyboard user stays where they were.
        focusSoon(`${card} [data-proposal-revert]`);
        return;
      }
      if (result.status === 404) {
        setState(id, "expired");
      } else if (result.status === 412) {
        setState(id, "stale");
      } else {
        setError(result.error);
        setState(id, "pending");
      }
    });
  };

  const revert = () => {
    if (reverting || appliedEtag === undefined) return;
    setError(null);
    setReverting(true);
    void revertConfig(appliedEtag).then((refusal) => {
      setReverting(false);
      if (refusal) setError(refusal.error);
      else setState(id, "reverted");
    });
  };

  if (state === "dismissed") {
    return (
      <div
        data-proposal-card={id}
        data-proposal-state={state}
        className="content-fade flex items-center gap-2 text-[0.78125rem] text-ink-muted"
      >
        <span>Config change dismissed</span>
        <button
          type="button"
          className="pressable rounded px-1 text-ink-secondary underline underline-offset-2 hover:text-ink-primary touch:min-h-[44px]"
          onClick={() => setState(id, "pending")}
        >
          Show
        </button>
      </div>
    );
  }

  return (
    <section
      data-proposal-card={id}
      data-proposal-state={state}
      aria-label={`Config change: ${proposal.summary}`}
      className="content-fade space-y-2 rounded-lg border border-edge bg-canvas p-3"
    >
      <p
        data-proposal-status
        tabIndex={-1}
        className="flex items-center gap-1.5 text-[0.8125rem] text-ink-secondary outline-none"
      >
        {state === "applied" || state === "unchanged" ? (
          <Check size={13} aria-hidden className="shrink-0 text-ink-primary" />
        ) : (
          <SlidersHorizontal size={13} aria-hidden className="shrink-0" />
        )}
        <span>{HEADER[state](count)}</span>
      </p>
      <p className="text-[0.875rem] leading-snug text-ink-primary">{proposal.why}</p>
      <Fold open={state !== "reverted"}>
        <ul className="space-y-0.5">
          {proposal.changes.map((change) => (
            <li
              key={change}
              className="flex gap-2 font-mono text-[0.75rem] leading-snug [overflow-wrap:anywhere] text-ink-secondary"
            >
              <span aria-hidden className="shrink-0">
                ·
              </span>
              <span className="min-w-0">{change}</span>
            </li>
          ))}
        </ul>
      </Fold>
      <div className="flex flex-wrap items-center gap-2 pt-0.5">
        {state === "pending" || state === "applying" ? (
          <>
            <Button
              variant="primary"
              data-proposal-apply
              aria-disabled={state === "applying"}
              onClick={apply}
            >
              {state === "applying" ? "Applying…" : "Apply"}
            </Button>
            <Button variant="ghost" onClick={() => setState(id, "dismissed")}>
              Dismiss
            </Button>
          </>
        ) : state === "applied" ? (
          <Button data-proposal-revert aria-disabled={reverting} onClick={revert}>
            Revert
          </Button>
        ) : null}
      </div>
      {error ? (
        <p role="alert" className="text-[0.78125rem] leading-snug text-ink-primary">
          {error}
        </p>
      ) : null}
    </section>
  );
}
