import { Check, Minus } from "lucide-react";
import { useBackendsQuery, useDoctorQuery } from "../api/config.ts";
import { useRescanMutation } from "../api/queries.ts";
import { PROVIDER_LABEL } from "../utils/format.ts";
import { Button } from "./Button.tsx";
import { CopyIconButton } from "./CopyButton.tsx";
import { PathText } from "./PathText.tsx";

interface Place {
  path: string;
  found: boolean;
  note: string;
}

function Row({ place }: { place: Place }) {
  return (
    <li className="flex min-w-0 flex-wrap items-start justify-between gap-x-2 gap-y-0.5 py-1.5 text-[0.8125rem] leading-snug">
      <span className="flex min-w-0 flex-1 basis-40 items-start gap-2">
        {place.found ? (
          <Check size={13} aria-hidden className="mt-[3px] shrink-0 text-ink-primary" />
        ) : (
          <Minus size={13} aria-hidden className="mt-[3px] shrink-0 text-ink-muted" />
        )}
        <span
          className={`min-w-0 flex-1 [overflow-wrap:anywhere] ${place.found ? "text-ink-primary" : "text-ink-secondary"}`}
        >
          <PathText path={place.path} />
        </span>
      </span>
      <span className="min-w-0 max-w-full pl-5 text-[0.75rem] [overflow-wrap:anywhere] text-ink-muted sm:pl-0">
        {place.note}
      </span>
    </li>
  );
}

/** Every folder the server read, or tried to, with what it found there. */
export function WhereWeLooked() {
  const doctor = useDoctorQuery();
  const backends = useBackendsQuery();
  const rescan = useRescanMutation();
  if (doctor.isPending) return <p className="text-[0.8125rem] text-ink-muted">Reading…</p>;
  if (!doctor.data) {
    return (
      <p className="text-[0.8125rem] text-ink-secondary">
        The local server did not say. Try again.
      </p>
    );
  }
  const data = doctor.data;
  const installedClis = new Set(
    (backends.data?.backends ?? []).filter((item) => item.installed).map((item) => item.id),
  );
  const places: Place[] = [];
  if (data.hub) {
    places.push({
      path: data.hub.path,
      found: data.hub.agentsMd || data.hub.skillsFolder,
      note: data.hub.skillsFolder ? "shared skills" : data.hub.agentsMd ? "AGENTS.md" : "not found",
    });
  }
  for (const root of data.skillRoots) {
    if (places.some((place) => place.path === root.path)) continue;
    places.push({
      path: root.path,
      found: root.exists,
      note: root.exists ? (root.origin === "config" ? "added" : "skills") : "not found",
    });
  }
  // Group providers that share the same home folder (such as Gemini CLI and Antigravity in ~/.gemini).
  const byHome = new Map<
    string,
    { names: string[]; detected: boolean; enabled: boolean; cliInstalled: boolean }
  >();
  for (const provider of data.providers) {
    const name = PROVIDER_LABEL[provider.id as keyof typeof PROVIDER_LABEL] ?? provider.id;
    const cliInstalled = installedClis.has(provider.id as never);
    const existing = byHome.get(provider.home);
    if (existing) {
      if (!existing.names.includes(name)) existing.names.push(name);
      existing.detected = existing.detected || provider.detected;
      existing.enabled = existing.enabled || provider.enabled;
      existing.cliInstalled = existing.cliInstalled || cliInstalled;
    } else {
      byHome.set(provider.home, {
        names: [name],
        detected: provider.detected,
        enabled: provider.enabled,
        cliInstalled,
      });
    }
  }
  for (const [homePath, info] of byHome) {
    const label = info.names.join(" & ");
    const note = info.detected
      ? info.enabled
        ? label
        : `${label}, off`
      : info.cliInstalled
        ? `${label}, installed (no folder yet)`
        : `${label}, not found`;
    places.push({ path: homePath, found: info.detected, note });
  }
  return (
    <div className="space-y-2.5">
      <ul aria-label="Places Skill Atlas looked" className="divide-y divide-hairline">
        {places.map((place) => (
          <Row key={`${place.path}-${place.note}`} place={place} />
        ))}
      </ul>
      <div className="flex flex-wrap items-center justify-between gap-2 border-t border-hairline pt-2 text-[0.78125rem] text-ink-muted">
        <span className="flex min-w-0 flex-1 basis-44 items-center gap-1">
          <span className="shrink-0">Config</span>
          <PathText path={data.config.file} className="min-w-0 flex-1 truncate" />
          <CopyIconButton label="Copy the config.json path" getText={() => data.config.file} />
        </span>
        <Button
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
