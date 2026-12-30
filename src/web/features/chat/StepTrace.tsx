import { Compass, Search } from "lucide-react";
import { FileText } from "../../shared/ui/mapIcons.tsx";
import { CapLine } from "../../shared/ui/Marks.tsx";
import { breakAfterSlashes } from "../../shared/ui/PathText.tsx";
import type { AtlasIndex } from "../../shared/utils/atlasIndex.ts";
import { resolvePathTarget } from "../../shared/utils/pathTargets.ts";
import { atlasLinkProps } from "./atlasLinkProps.ts";

const ICON = { size: 12, "aria-hidden": true, className: "block" } as const;

function StepIcon({ step }: { step: string }) {
  if (step.startsWith("Reading ")) return <FileText {...ICON} />;
  if (/^(?:Searching|Listing) /.test(step)) return <Search {...ICON} />;
  return <Compass {...ICON} />;
}

/** Claude may repeat a step, so each row is keyed by its text and how often it came before. */
function keyedSteps(steps: readonly string[]): { key: string; step: string }[] {
  const seen = new Map<string, number>();
  return steps.map((step) => {
    const nth = (seen.get(step) ?? 0) + 1;
    seen.set(step, nth);
    return { key: `${step}#${nth}`, step };
  });
}

function StepRow({ step, index }: { step: string; index: AtlasIndex }) {
  const read = /^Reading (.+)$/.exec(step)?.[1];
  // Steps name files from `~/.agents`. The full path matches that exact file, never a namesake.
  const target = read === undefined ? null : resolvePathTarget(index, `~/.agents/${read}`);
  return (
    <li
      className={`content-fade relative flex items-start gap-1.5 py-[3px] ${
        target ? "touch:py-[13px]" : ""
      }`}
    >
      <CapLine line="text-[0.75rem] leading-normal">
        <StepIcon step={step} />
      </CapLine>
      <span className="min-w-0 leading-normal [overflow-wrap:anywhere]">
        {target && read !== undefined ? (
          <>
            Reading{" "}
            <a
              {...atlasLinkProps(index, target)}
              className="text-link underline decoration-link/40 decoration-1 underline-offset-[3px] transition-[text-decoration-color] duration-(--dur-base) ease-out-soft after:absolute after:inset-0 hover:decoration-link"
            >
              {breakAfterSlashes(read)}
            </a>
          </>
        ) : (
          step
        )}
      </span>
    </li>
  );
}

/** What Claude did for one reply, in order. A file it read links to that file in the side panel. */
export function StepTrace({ steps, index }: { steps: readonly string[]; index: AtlasIndex }) {
  return (
    <ul className="ml-[5px] border-l border-hairline pr-1 pl-2.5 text-[0.75rem] text-ink-muted">
      {keyedSteps(steps).map(({ key, step }) => (
        <StepRow key={key} step={step} index={index} />
      ))}
    </ul>
  );
}
