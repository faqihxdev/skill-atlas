import type { AddressInfo } from "node:net";
import path from "node:path";
import { createAdaptorServer, type ServerType } from "@hono/node-server";
import { urlHost } from "../../shared/ports.ts";
import { log, reportError } from "../shared/log.ts";
import type { Roots } from "../shared/model.ts";
import { configFileFor } from "../shared/plan.ts";
import { HostGuard } from "./hosts.ts";
import { createApp, type AppOptions, type ServerInfo } from "./http.ts";
import { AtlasService } from "./service.ts";
import { Watcher } from "./watch.ts";

export interface ServeOptions {
  roots: Roots;
  host: string;
  /** Tried in order. 0 asks the system for a free port. */
  ports: readonly number[];
  /** A folder holding the built `index.html`, or null to serve the API alone. */
  webDir: string | null;
  /** Set only for a dev server, so a dev page can never reach the owner's copy. */
  devWebPort?: number | null;
  /** Extra project workspace paths supplied via CLI `--project`. */
  projects?: readonly string[];
  info: ServerInfo;
  control?: AppOptions["control"];
}

export interface RunningServer {
  port: number;
  url: string;
  close(): Promise<void>;
}

export class PortInUseError extends Error {
  readonly ports: readonly number[];

  constructor(ports: readonly number[]) {
    super(`Port ${ports.join(", ")} is in use.`);
    this.ports = ports;
  }
}

function listen(server: ServerType, port: number, host: string): Promise<number | null> {
  return new Promise((resolve, reject) => {
    const onError = (error: NodeJS.ErrnoException) => {
      server.off("listening", onListening);
      if (error.code === "EADDRINUSE") resolve(null);
      else reject(error);
    };
    const onListening = () => {
      server.off("error", onError);
      resolve((server.address() as AddressInfo).port);
    };
    server.once("error", onError);
    server.once("listening", onListening);
    server.listen(port, host);
  });
}

/** Scans, watches and serves. The caller owns the process: this never exits it. */
export async function startServer(options: ServeOptions): Promise<RunningServer> {
  const { roots, host } = options;
  const service = new AtlasService(roots, {
    configFile: configFileFor(roots.dataDir, process.env),
    projects: options.projects ?? [],
  });
  await service.start();

  const watcher = new Watcher(() => service.scheduleRefresh(), {
    probe: () => {
      service.probeClaudeJson().catch((error: unknown) => reportError("probe", error));
    },
    config: () => {
      service.reloadConfig().catch((error: unknown) => reportError("read-config", error));
    },
    workspace: (id) => service.markWorkspaceChanged(id),
  });
  const rewatch = () => {
    watcher.reconfigure(service.watchSpecs());
    watcher.follow(service.linkedFolders());
  };
  rewatch();
  await service.probeClaudeJson();
  service.onRefresh(rewatch);

  const hosts = new HostGuard(options.devWebPort ? [options.devWebPort] : []);
  const staticRoot =
    options.webDir === null ? null : path.relative(process.cwd(), options.webDir) || ".";
  const app = createApp(service, staticRoot, {
    hosts,
    info: options.info,
    ...(options.control ? { control: options.control } : {}),
  });
  const server = createAdaptorServer({ fetch: app.fetch, hostname: urlHost(host) });

  const stop = async () => {
    watcher.close();
    await service.close();
    await new Promise<void>((resolve) => {
      server.close(() => resolve());
      if ("closeAllConnections" in server) server.closeAllConnections();
    });
  };

  let port: number | null = null;
  try {
    for (const candidate of options.ports) {
      port = await listen(server, candidate, host);
      if (port !== null) break;
    }
  } catch (error) {
    watcher.close();
    await service.close();
    throw error;
  }
  if (port === null) {
    watcher.close();
    await service.close();
    throw new PortInUseError(options.ports);
  }
  hosts.allowPort(port);
  const url = `http://${urlHost(host)}:${port}`;
  log("running", {
    url,
    ui: options.webDir !== null,
    reads: roots.agentsRoot,
    data: roots.dataDir,
  });
  return { port, url, close: stop };
}
