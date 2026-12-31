import { Check, FolderOpen } from "lucide-react";
import { useRef, useState } from "react";
import { probePath, type Probe, type Refusal } from "../api/config.ts";
import { plural } from "../utils/format.ts";
import { desktop } from "../utils/desktop.ts";
import { Button } from "./Button.tsx";
import { PathText } from "./PathText.tsx";

const PROBE_DELAY_MS = 250;

/** What a folder holds, in a line: "9 skills, AGENTS.md". */
function describeProbe(probe: Probe): string {
  const parts: string[] = [];
  if (probe.skills > 0) parts.push(plural(probe.skills, "skill"));
  if (probe.docs > 0) parts.push(plural(probe.docs, "instruction file"));
  if (probe.mcp > 0) parts.push(plural(probe.mcp, "MCP server"));
  for (const marker of probe.markers) if (!parts.includes(marker)) parts.push(marker);
  return parts.length > 0 ? parts.join(", ") : "Nothing an agent reads was found here";
}

type Status =
  | { kind: "idle" }
  | { kind: "checking" }
  | { kind: "found"; probe: Probe }
  | { kind: "refused"; error: string };

/**
 * A folder path, checked as it is typed: the server says what the folder holds before anything is
 * saved. In the desktop app a button opens the system's folder picker as well.
 */
export function PathField({
  id,
  label,
  placeholder,
  action,
  disabled = false,
  hint,
  mismatchHint,
  mismatchAction,
  acceptSuggestion,
  inputRef,
  onAdd,
  onSuggested,
}: {
  id: string;
  label: string;
  placeholder: string;
  action: string;
  disabled?: boolean;
  /** How a found folder would be used, after what it holds: "Adds a skill folder". */
  hint: (probe: Probe) => string | null;
  /** Shown when a folder exists and has content, but does not fit this field's expected type. */
  mismatchHint?: (probe: Probe) => string | null;
  /** Optional one-click transfer when a probed folder belongs to the other folder kind. */
  mismatchAction?: (
    probe: Probe,
  ) => { label: string; run: (path: string) => Promise<Refusal | null> } | null;
  /** Filters suggested alternate folders so a field never offers a folder kind it will reject. */
  acceptSuggestion?: (kind: "skills-folder" | "project") => boolean;
  inputRef?: (element: HTMLInputElement | null) => void;
  /** Saves the path; a refusal is shown under the field. */
  onAdd: (path: string, probe: Probe) => Promise<Refusal | null>;
  /** Optional shortcut when the user accepts an alternate folder suggested by the probe. */
  onSuggested?: (path: string) => void;
}) {
  const [value, setValue] = useState("");
  const [status, setStatus] = useState<Status>({ kind: "idle" });
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const timer = useRef<number | undefined>(undefined);
  const latest = useRef(0);
  const inputElement = useRef<HTMLInputElement | null>(null);
  const bindInput = (element: HTMLInputElement | null) => {
    inputElement.current = element;
    inputRef?.(element);
  };

  const check = (path: string, immediate = false) => {
    window.clearTimeout(timer.current);
    latest.current += 1;
    const seq = latest.current;
    setError(null);
    const trimmed = path.trim();
    if (trimmed === "") {
      setStatus({ kind: "idle" });
      return;
    }
    setStatus({ kind: "checking" });
    const runProbe = () => {
      void probePath(trimmed).then((result) => {
        if (seq !== latest.current) return;
        setStatus(
          result.ok
            ? { kind: "found", probe: result.probe }
            : { kind: "refused", error: result.error },
        );
      });
    };
    if (immediate) runProbe();
    else timer.current = window.setTimeout(runProbe, PROBE_DELAY_MS);
  };

  const usable = status.kind === "found" ? hint(status.probe) : null;
  const mismatch = status.kind === "found" && usable === null ? mismatchHint?.(status.probe) : null;
  const transfer =
    !disabled && status.kind === "found" && usable === null
      ? (mismatchAction?.(status.probe) ?? null)
      : null;

  const submit = async () => {
    if (disabled || saving) return;
    if (status.kind === "idle") {
      setError("Type a folder path first.");
      return;
    }
    if (status.kind !== "found" || usable === null) {
      if (mismatch && !transfer) setError(mismatch);
      return;
    }
    setSaving(true);
    const refusal = await onAdd(value.trim(), status.probe);
    setSaving(false);
    if (refusal) {
      setError(refusal.error);
      return;
    }
    setValue("");
    setStatus({ kind: "idle" });
  };

  const statusId = `${id}-status`;
  const rawSuggestion = status.kind === "found" && usable === null ? status.probe.suggestion : null;
  const suggestion =
    rawSuggestion && (!acceptSuggestion || acceptSuggestion(rawSuggestion.kind))
      ? rawSuggestion
      : null;

  return (
    <div className="space-y-1.5">
      <label htmlFor={id} className="block text-[0.8125rem] font-medium text-ink-primary">
        {label}
      </label>
      <form
        className="flex flex-wrap items-center gap-1.5"
        onSubmit={(event) => {
          event.preventDefault();
          void submit();
        }}
      >
        <input
          ref={bindInput}
          id={id}
          type="text"
          spellCheck={false}
          autoComplete="off"
          disabled={disabled}
          value={value}
          placeholder={placeholder}
          aria-describedby={statusId}
          aria-invalid={error !== null || undefined}
          className="min-h-[min(2rem,40px)] min-w-0 flex-1 basis-48 rounded-md border border-control-edge bg-canvas px-2.5 font-mono text-[0.8125rem] text-ink-primary outline-none placeholder:font-sans placeholder:text-ink-muted focus:border-ink-primary disabled:cursor-not-allowed disabled:opacity-50 touch:min-h-[44px]"
          onChange={(event) => {
            setValue(event.target.value);
            check(event.target.value);
          }}
        />
        {desktop ? (
          <Button
            disabled={disabled}
            onClick={() => {
              void desktop?.pickFolder().then((picked) => {
                if (picked === null) return;
                setValue(picked);
                check(picked, true);
              });
            }}
          >
            <FolderOpen size={14} aria-hidden />
            Choose…
          </Button>
        ) : null}
        <Button
          type="submit"
          variant="primary"
          disabled={disabled}
          aria-disabled={disabled || saving || status.kind !== "found" || usable === null}
        >
          {saving ? "Adding…" : action}
        </Button>
      </form>
      <p
        id={statusId}
        role={error || status.kind === "refused" ? "alert" : "status"}
        className={`flex items-start gap-1.5 text-[0.78125rem] leading-snug ${
          error || status.kind === "refused"
            ? "text-ink-primary"
            : status.kind === "found" && usable
              ? "text-ink-secondary"
              : "text-ink-muted"
        }`}
      >
        {status.kind === "found" && usable && !error ? (
          <Check size={13} aria-hidden className="mt-[2px] shrink-0 text-ink-primary" />
        ) : null}
        <span className="min-w-0">
          {error
            ? error
            : status.kind === "checking"
              ? "Checking folder…"
              : status.kind === "refused"
                ? status.error
                : status.kind === "found"
                  ? usable
                    ? `${describeProbe(status.probe)}. ${usable}.`
                    : transfer
                      ? describeProbe(status.probe)
                      : (mismatch ?? describeProbe(status.probe))
                  : ""}
        </span>
      </p>
      {transfer ? (
        <div className="flex flex-wrap items-center gap-2 rounded-md border border-hairline bg-canvas px-2.5 py-2 text-[0.78125rem]">
          <span className="min-w-0 flex-1 basis-44 text-ink-secondary">{mismatch}</span>
          <Button
            variant="secondary"
            aria-disabled={saving}
            onClick={() => {
              if (saving) return;
              setSaving(true);
              setError(null);
              void transfer.run(value.trim()).then((refusal) => {
                setSaving(false);
                if (refusal) {
                  setError(refusal.error);
                  return;
                }
                setValue("");
                setStatus({ kind: "idle" });
              });
            }}
          >
            {saving ? "Adding…" : transfer.label}
          </Button>
        </div>
      ) : null}
      {suggestion ? (
        <div className="flex flex-wrap items-center gap-2 rounded-md border border-hairline bg-canvas px-2.5 py-2 text-[0.78125rem]">
          <span className="min-w-0 flex-1 basis-44 [overflow-wrap:anywhere] text-ink-secondary">
            {suggestion.reason}:{" "}
            <PathText path={suggestion.path} className="text-[0.75rem] text-ink-primary" />
          </span>
          <Button
            onClick={() => {
              setValue(suggestion.path);
              onSuggested?.(suggestion.path);
              check(suggestion.path, true);
              inputElement.current?.focus({ preventScroll: true });
            }}
          >
            Use that folder
          </Button>
        </div>
      ) : null}
    </div>
  );
}
