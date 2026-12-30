import { constants, existsSync } from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { backendInfo, detectBackends, type ConfigStore } from "../../server/app/cliSupport.ts";
import { expandTilde, tildePath } from "../../server/shared/files.ts";
import { buildPlan, defaultRootsForDataDir } from "../../server/shared/plan.ts";
import { AGENT_BACKEND_IDS, type AgentBackendId } from "../../shared/atlas.ts";
import { API_PORT, portFrom } from "../../shared/ports.ts";
import { PROVIDER_NAMES } from "../../shared/providers.ts";
import { dataDirId, health, liveInstance, readInstance, type Instance } from "../instance.ts";
import { EXIT, print, printJson, type ExitCode } from "../output.ts";
import { CLI_FILE, findWebDir, runsFromNpxCache, tilde, VERSION } from "../paths.ts";
import { mechanismFor } from "./autostart.ts";
import { PROVIDER_SKILL_DIRS } from "./skill.ts";

interface Check {
  id: string;
  status: "ok" | "warn" | "fail";
  summary: string;
  hint?: string;
}

const MIN_NODE = 22;

async function exists(file: string): Promise<boolean> {
  return fs.access(file).then(
    () => true,
    () => false,
  );
}

async function writable(dir: string): Promise<boolean> {
  return fs.access(dir, constants.W_OK).then(
    () => true,
    () => false,
  );
}

/** Read-only. Prints paths and states, never a value from a config file or the environment. */
async function collectChecks(home: string, dataDir: string, store: ConfigStore): Promise<Check[]> {
  const checks: Check[] = [];
  const show = (file: string) => tilde(file, home);

  const major = Number(process.versions.node.split(".")[0]);
  checks.push(
    major >= MIN_NODE
      ? runsFromNpxCache()
        ? {
            id: "runtime",
            status: "warn",
            summary: `Node ${process.versions.node} on ${process.platform}, run through npx`,
            hint: "Autostart needs an installed copy: npm i -g skill-atlas",
          }
        : {
            id: "runtime",
            status: "ok",
            summary: `Node ${process.versions.node} on ${process.platform}`,
          }
      : {
          id: "runtime",
          status: "fail",
          summary: `Node ${process.versions.node} is older than ${MIN_NODE}`,
          hint: `Install Node ${MIN_NODE} or newer.`,
        },
  );

  const webDir = findWebDir(process.env["SKILL_ATLAS_DIST"]);
  checks.push(
    webDir === null
      ? {
          id: "web",
          status: "fail",
          summary: "No built UI found",
          hint: "Run pnpm build, or reinstall.",
        }
      : { id: "web", status: "ok", summary: `UI in ${show(webDir)}` },
  );

  if (await exists(dataDir)) {
    checks.push(
      (await writable(dataDir))
        ? { id: "data-dir", status: "ok", summary: `Data in ${show(dataDir)}` }
        : { id: "data-dir", status: "fail", summary: `${show(dataDir)} is not writable` },
    );
  } else {
    checks.push({
      id: "data-dir",
      status: "ok",
      summary: `${show(dataDir)} is created on first start`,
    });
  }

  await store.load();
  const snap = store.snapshot();
  const where = `${show(store.file)}${store.managed ? " (managed)" : ""}`;
  checks.push(
    snap.status === "missing"
      ? { id: "config", status: "ok", summary: `No config file yet, defaults apply (${where})` }
      : snap.status === "ok"
        ? { id: "config", status: "ok", summary: `${where} is valid` }
        : {
            id: "config",
            status: "fail",
            summary: `${where} has ${snap.issues.length} issue(s) at ${snap.issues.map((issue) => `/${issue.path.split(".").join("/")}`).join(", ")}`,
            hint:
              snap.status === "unsupported"
                ? "A newer Skill Atlas wrote it. Update this one."
                : "Run skill-atlas config validate",
          },
  );

  const recorded = await readInstance(dataDir);
  const live = recorded === null ? null : await liveInstance(dataDir);
  checks.push(
    recorded === null
      ? { id: "instance", status: "ok", summary: "No server running for this data folder" }
      : live === null
        ? {
            id: "instance",
            status: "warn",
            summary: "instance.json names a server that is gone",
            hint: "The next start replaces it.",
          }
        : {
            id: "instance",
            status: "ok",
            summary: `Running at ${live.url}, version ${live.version}`,
          },
  );

  const port = portFrom("SKILL_ATLAS_PORT", process.env["SKILL_ATLAS_PORT"], API_PORT);
  const answer = port === 0 ? null : await health(`http://127.0.0.1:${port}`);
  checks.push(
    port === 0
      ? { id: "port", status: "ok", summary: "The system picks a free port at start" }
      : answer === null
        ? { id: "port", status: "ok", summary: `Port ${port} answers no Skill Atlas` }
        : answer.dataDirId === dataDirId(dataDir)
          ? { id: "port", status: "ok", summary: `Port ${port} serves this data folder` }
          : {
              id: "port",
              status: "warn",
              summary: `Port ${port} serves Skill Atlas for another data folder`,
              hint: "serve --port auto picks a free port instead.",
            },
  );

  for (const [id, { skills, marker }] of Object.entries(PROVIDER_SKILL_DIRS)) {
    const markerDir = path.join(home, marker);
    const skillsDir = path.join(home, skills);
    if (!(await exists(markerDir))) continue;
    checks.push({
      id: `provider:${id}`,
      status: "ok",
      summary: (await exists(skillsDir))
        ? `${show(skillsDir)} found`
        : `${show(markerDir)} found, no skills folder`,
    });
  }

  const registered = await mechanismFor(process.platform, "skill-atlas").installed();
  checks.push(
    registered === null
      ? { id: "autostart", status: "ok", summary: "Autostart is not installed" }
      : registered.includes(CLI_FILE)
        ? { id: "autostart", status: "ok", summary: "Autostart runs this copy at login" }
        : {
            id: "autostart",
            status: "warn",
            summary: "Autostart runs another copy of Skill Atlas",
            hint: "Run skill-atlas autostart install from the copy you use.",
          },
  );
  return checks;
}

/** Where each chat CLI is and what it can do, found the way the server finds them. */
async function chatDetails(home: string, store: ConfigStore) {
  const chat = store.current.chat;
  const cliPaths: Partial<Record<AgentBackendId, string>> = {};
  for (const id of AGENT_BACKEND_IDS) {
    const raw = chat?.cliPaths?.[id];
    if (raw) cliPaths[id] = expandTilde(raw, os.homedir());
  }
  const detections = await detectBackends({ env: process.env, cliPaths });
  return {
    configured: { backend: chat?.backend ?? null, model: chat?.model ?? null },
    backends: detections.map((detection) => {
      const info = backendInfo(detection, process.env);
      return {
        id: info.id,
        label: info.label,
        installed: info.installed,
        supported: info.supported,
        version: info.version,
        testedVersion: info.testedVersion,
        source: info.source,
        // A path from an environment variable stays out of the report, like every env value.
        command:
          info.source === "env" || detection.found === null
            ? null
            : tildePath(detection.found, home),
        readOnly: info.readOnly,
        ...(info.reason ? { reason: info.reason } : {}),
      };
    }),
  };
}

/** What the app would scan with this config, in paths and states only. */
async function scanDetails(home: string, dataDir: string, store: ConfigStore) {
  const shown = (abs: string) => tildePath(abs, home);
  const config = store.current;
  const plan = await buildPlan(defaultRootsForDataDir(dataDir), { config });
  return {
    hub: plan.hub
      ? {
          path: shown(plan.hub.dir),
          agentsMd: plan.hub.agentsMd !== null,
          registry: plan.hub.registry !== null,
          syncList: plan.hub.syncList !== null,
          skillsFolder: plan.hub.skillsDirExists,
        }
      : null,
    providers: plan.providers.map((provider) => ({
      id: provider.id,
      name: PROVIDER_NAMES[provider.id],
      detected: provider.detected,
      enabled: provider.enabled,
      core: provider.core,
      home: shown(provider.home),
      homeFrom: provider.homeSource,
      skillFolders: (plan.providerSkillDirs[provider.id] ?? []).map(shown),
    })),
    skillRoots: plan.skillRoots.map((root) => ({
      id: root.id,
      path: root.label,
      origin: root.origin,
      exists: existsSync(root.path),
    })),
    workspaces: (config.workspaces ?? []).map((workspace) => {
      const abs = expandTilde(workspace.path, home);
      return { id: workspace.id, path: shown(abs), source: "config", exists: existsSync(abs) };
    }),
  };
}

function instanceDetails(live: Instance | null) {
  return live === null
    ? { running: false }
    : { running: true, url: live.url, port: live.port, version: live.version };
}

export async function runDoctor(
  json: boolean,
  home: string,
  dataDir: string,
  store: ConfigStore,
): Promise<ExitCode> {
  const checks = await collectChecks(home, dataDir, store);
  const failed = checks.some((check) => check.status === "fail");
  const [chat, scan, live] = await Promise.all([
    chatDetails(home, store),
    scanDetails(home, dataDir, store),
    liveInstance(dataDir),
  ]);
  for (const backend of chat.backends) {
    if (!backend.installed) continue;
    checks.push({
      id: `chat:${backend.id}`,
      status: backend.supported ? "ok" : "warn",
      summary: `${backend.label} ${backend.version ?? "(no version)"}${backend.command ? ` at ${backend.command}` : ""}`,
      ...(backend.reason ? { hint: backend.reason } : {}),
    });
  }
  if (json) {
    const snap = store.snapshot();
    printJson({
      version: VERSION,
      ok: !failed,
      os: { platform: process.platform, release: os.release(), arch: process.arch },
      node: process.version,
      dataDir: tildePath(dataDir, home),
      config: {
        file: tildePath(snap.file, home),
        managed: snap.managed,
        status: snap.status,
        valid: snap.status === "ok" || snap.status === "missing",
        issues: snap.issues,
        canRevert: store.canRevert,
      },
      ...scan,
      chat,
      instance: instanceDetails(live),
      checks,
    });
  } else {
    for (const check of checks) {
      const mark = { ok: "ok  ", warn: "warn", fail: "FAIL" }[check.status];
      print(`${mark}  ${check.id.padEnd(20)} ${check.summary}`);
      if (check.hint) print(`      ${"".padEnd(20)} ${check.hint}`);
    }
  }
  return failed ? EXIT.failed : EXIT.ok;
}
