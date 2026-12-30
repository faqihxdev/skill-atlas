import { createHash, timingSafeEqual } from "node:crypto";
import { serveStatic } from "@hono/node-server/serve-static";
import { Hono, type Context } from "hono";
import { streamSSE } from "hono/streaming";
import {
  agentBackendIdSchema,
  CHAT_MAX_LENGTH,
  CHAT_MIN_LENGTH,
  chatRequestSchema,
  clientErrorSchema,
  searchQuerySchema,
} from "../../shared/atlas.ts";
import { WORKSPACE_ID } from "../../shared/config.ts";
import { API_PORT } from "../../shared/ports.ts";
import { AskError } from "../features/ask/ask.ts";
import type { WriteResult } from "../features/config/store.ts";
import { reportError } from "../shared/log.ts";
import { HostGuard } from "./hosts.ts";
import type { AtlasService } from "./service.ts";

/** Mermaid and React Flow write inline styles, so `style-src` allows them. Scripts stay same-origin. */
const CONTENT_SECURITY_POLICY = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: blob:",
  "font-src 'self' data:",
  "connect-src 'self'",
  "object-src 'none'",
  "base-uri 'none'",
  "form-action 'none'",
  "frame-ancestors 'none'",
].join("; ");

const HEARTBEAT_MS = 25_000;
const FINDING_ID = /^[0-9a-f]{12}$/;
const SESSION_ID = /^[a-zA-Z0-9_-]{8,64}$/;
const PROPOSAL_ID = /^[0-9a-f]{12}$/;
const MAX_SETTINGS_BYTES = 64 * 1024;
const TOO_LARGE = Symbol("too large");
const UTF8 = new TextEncoder();

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

async function readJson(request: Request): Promise<unknown> {
  const text = await request.text().catch(() => "");
  if (UTF8.encode(text).length > MAX_SETTINGS_BYTES) return TOO_LARGE;
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return null;
  }
}

async function bodyEtagOf(request: Request): Promise<unknown> {
  const body = await readJson(request);
  return isRecord(body) ? body["etag"] : undefined;
}

/** The etag a write is based on: `If-Match` first, then `etag` in the body. */
function ifMatchOf(c: Context, bodyEtag: unknown): string | null {
  const header = c.req.header("if-match")?.replace(/^W\//, "").replace(/^"|"$/g, "");
  return header ?? (typeof bodyEtag === "string" ? bodyEtag : null);
}

function writeResponse(c: Context, result: WriteResult & { rescan?: boolean }): Response {
  if (result.ok) {
    c.header("ETag", `"${result.etag}"`);
    return c.json({
      ok: true,
      etag: result.etag,
      config: result.config,
      changed: result.changed,
      rescan: result.rescan ?? false,
    });
  }
  const { ok: _ok, status, ...rest } = result;
  return c.json(rest, status);
}

/** What `/api/health` adds so a launcher can tell which data folder a server owns. */
export interface ServerInfo {
  version: string;
  commit?: string | null;
  apiVersion: number;
  dataDirId: string;
  pid: number;
}

export interface AppOptions {
  /** Defaults to the owner's port. A dev server also allows its dev web port. */
  hosts?: HostGuard;
  info?: ServerInfo;
  /** Lets the launcher holding `token` (from instance.json) stop the server gracefully. */
  control?: { token: string; shutdown: () => void };
}

function sameSecret(given: string, expected: string): boolean {
  const digest = (value: string) => createHash("sha256").update(value).digest();
  return timingSafeEqual(digest(given), digest(expected));
}

export function createApp(
  service: AtlasService,
  staticRoot: string | null,
  options: AppOptions = {},
): Hono {
  const hosts = options.hosts ?? new HostGuard([API_PORT]);
  /** Settings writes need a page of this app behind them, not only the CSRF header. */
  const fromApp = (origin: string | undefined) => origin !== undefined && hosts.hasOrigin(origin);
  const app = new Hono();

  app.onError((error, c) => {
    reportError("request", error, { method: c.req.method, path: c.req.path });
    return c.json({ error: "The server could not do that. Its log says why." }, 500);
  });

  app.use("*", async (c, next) => {
    // A page on another site can reach 127.0.0.1 through DNS rebinding; its Host header gives it away.
    const host = (c.req.header("host") ?? "").toLowerCase();
    if (!hosts.has(host)) return c.text("Forbidden", 403);

    if (c.req.method !== "GET" && c.req.method !== "HEAD") {
      const origin = c.req.header("origin");
      if (origin !== undefined && !hosts.hasOrigin(origin)) return c.text("Forbidden", 403);
      // A custom header forces a CORS preflight, which this server never approves.
      if (c.req.header("x-skill-atlas") !== "1") return c.text("Forbidden", 403);
    }

    await next();
    c.header("X-Content-Type-Options", "nosniff");
    c.header("Referrer-Policy", "no-referrer");
    c.header("Cross-Origin-Resource-Policy", "same-origin");
    if (!c.req.path.startsWith("/api/")) {
      c.header("Content-Security-Policy", CONTENT_SECURITY_POLICY);
    }
    return undefined;
  });

  app.get("/api/health", (c) =>
    c.json({ app: "skill-atlas", scannedAt: service.scannedAt, ...options.info }),
  );

  app.post("/api/shutdown", (c) => {
    const control = options.control;
    if (!control) return c.json({ error: "Not found" }, 404);
    const given = /^Bearer (.+)$/.exec(c.req.header("authorization") ?? "")?.[1] ?? "";
    if (!sameSecret(given, control.token)) return c.json({ error: "Forbidden" }, 403);
    setTimeout(control.shutdown, 0);
    return c.json({ ok: true });
  });

  app.get("/api/atlas", async (c) => {
    const workspace = c.req.query("workspace") ?? "global";
    if (!WORKSPACE_ID.test(workspace)) return c.json({ error: "Unknown workspace" }, 404);
    const body = await service.workspaceAtlasJson(workspace);
    if (!body) return c.json({ error: "Unknown workspace" }, 404);
    c.header("Cache-Control", "no-store");
    return c.body(body, 200, { "Content-Type": "application/json; charset=utf-8" });
  });

  app.get("/api/workspaces", (c) => {
    c.header("Cache-Control", "no-store");
    return c.json(service.workspaces());
  });

  app.get("/api/doctor", (c) => {
    c.header("Cache-Control", "no-store");
    return c.json(service.doctor());
  });

  app.get("/api/config", (c) => {
    c.header("Cache-Control", "no-store");
    const view = service.configView();
    c.header("ETag", `"${view.etag}"`);
    return c.json(view);
  });

  app.patch("/api/config", async (c) => {
    if (!fromApp(c.req.header("origin"))) return c.json({ error: "Forbidden" }, 403);
    const body = await readJson(c.req.raw);
    if (body === TOO_LARGE) return c.json({ error: "Settings are limited to 64 KiB" }, 413);
    if (!isRecord(body)) return c.json({ error: "Send a JSON object" }, 400);
    const { etag: bodyEtag, ...patch } = body;
    return writeResponse(c, await service.patchConfig(patch, ifMatchOf(c, bodyEtag)));
  });

  app.post("/api/config/proposals/:id/apply", async (c) => {
    if (!fromApp(c.req.header("origin"))) return c.json({ error: "Forbidden" }, 403);
    const id = c.req.param("id");
    if (!PROPOSAL_ID.test(id)) return c.json({ error: "Unknown proposal" }, 404);
    const etag = ifMatchOf(c, await bodyEtagOf(c.req.raw));
    const result = await service.applyConfigProposal(id, etag);
    if (!result.ok && result.status === 404) return c.json({ error: result.error }, 404);
    return writeResponse(c, result);
  });

  app.post("/api/config/revert", async (c) => {
    if (!fromApp(c.req.header("origin"))) return c.json({ error: "Forbidden" }, 403);
    const etag = ifMatchOf(c, await bodyEtagOf(c.req.raw));
    return writeResponse(c, await service.revertConfig(etag));
  });

  app.post("/api/config/reset", async (c) => {
    if (!fromApp(c.req.header("origin"))) return c.json({ error: "Forbidden" }, 403);
    const result = await service.resetConfig(ifMatchOf(c, await bodyEtagOf(c.req.raw)));
    return result.ok
      ? c.json({ ok: true, damagedCopy: service.displayPath(result.damagedCopy) })
      : c.json({ error: result.error }, result.status);
  });

  app.post("/api/config/cli-path", async (c) => {
    if (!fromApp(c.req.header("origin"))) return c.json({ error: "Forbidden" }, 403);
    const body = await readJson(c.req.raw);
    if (!isRecord(body) || !("path" in body)) {
      return c.json({ error: "Send { backend?, path }" }, 400);
    }
    const etag = ifMatchOf(c, body["etag"]);
    return writeResponse(c, await service.setCliPath(body["backend"], body["path"], etag));
  });

  app.post("/api/config/probe-path", async (c) => {
    if (!fromApp(c.req.header("origin"))) return c.json({ error: "Forbidden" }, 403);
    const body = await readJson(c.req.raw);
    if (!isRecord(body)) return c.json({ error: "Send { path }" }, 400);
    const result = await service.probePath(body["path"]);
    if (!result.ok) return c.json({ error: result.error }, result.status);
    const { ok: _ok, ...rest } = result;
    return c.json(rest);
  });

  app.post("/api/rescan", async (c) => {
    await service.refresh();
    return c.json({ ok: true });
  });

  app.get("/api/file", async (c) => {
    const rawWorkspace = c.req.query("workspace");
    if (rawWorkspace !== undefined && !WORKSPACE_ID.test(rawWorkspace)) {
      return c.json({ error: "Unknown workspace" }, 404);
    }
    const content = await service.fileContent(
      c.req.query("node") ?? "",
      c.req.query("path") ?? "",
      rawWorkspace,
    );
    if (!content) return c.json({ error: "File not found or not text" }, 404);
    c.header("Cache-Control", "no-store");
    return c.json(content);
  });

  app.get("/api/search", async (c) => {
    const parsed = searchQuerySchema.safeParse({ q: c.req.query("q") ?? "" });
    if (!parsed.success) {
      return c.json({ error: "Query must be between 2 and 200 characters" }, 400);
    }
    const workspace = c.req.query("workspace") ?? "global";
    if (!WORKSPACE_ID.test(workspace)) return c.json({ error: "Unknown workspace" }, 404);
    const found = await service.searchWorkspace(workspace, parsed.data.q);
    if (!found) return c.json({ error: "Unknown workspace" }, 404);
    c.header("Cache-Control", "no-store");
    return c.json(found);
  });

  app.post("/api/chat", async (c) => {
    const parsed = chatRequestSchema.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) {
      return c.json(
        {
          error: `Send a message of ${CHAT_MIN_LENGTH} to ${CHAT_MAX_LENGTH} characters, with a known backend and model name`,
        },
        400,
      );
    }
    if (!service.canChat(parsed.data.sessionId)) {
      return c.json({ error: "Two chats are already running. Wait for one to finish." }, 429);
    }
    c.header("Cache-Control", "no-store");
    return streamSSE(c, async (stream) => {
      const controller = new AbortController();
      stream.onAbort(() => controller.abort());
      const send = async (event: string, data: unknown) => {
        if (!stream.aborted) await stream.writeSSE({ event, data: JSON.stringify(data) });
      };
      try {
        const result = await service.chat(parsed.data, {
          signal: controller.signal,
          onSession: (sessionId) => {
            send("session", { sessionId }).catch((error: unknown) =>
              reportError("ask-stream", error),
            );
          },
          onStatus: (status) => {
            send("status", status).catch((error: unknown) => reportError("ask-stream", error));
          },
          onDelta: (delta) => {
            send("delta", delta).catch((error: unknown) => reportError("ask-stream", error));
          },
          onAction: (action) => {
            send("action", action).catch((error: unknown) => reportError("ask-stream", error));
          },
        });
        await send("result", result);
      } catch (error) {
        if (controller.signal.aborted) return;
        if (!(error instanceof AskError)) reportError("ask", error);
        const message =
          error instanceof AskError
            ? error.message
            : "The server could not answer. Its log says why.";
        await send("error", { message });
      }
    });
  });

  app.get("/api/chat/backends", async (c) => {
    c.header("Cache-Control", "no-store");
    return c.json(await service.chatBackends(false));
  });

  app.post("/api/chat/backends/refresh", async (c) => {
    c.header("Cache-Control", "no-store");
    return c.json(await service.chatBackends(true));
  });

  app.get("/api/chat/backends/:id/models", async (c) => {
    const id = agentBackendIdSchema.safeParse(c.req.param("id"));
    if (!id.success) return c.json({ error: "Unknown backend" }, 404);
    c.header("Cache-Control", "no-store");
    return c.json(await service.chatModels(id.data));
  });

  app.delete("/api/chat/:id", async (c) => {
    const id = c.req.param("id");
    if (!SESSION_ID.test(id)) return c.json({ error: "Unknown session" }, 404);
    await service.closeChatSession(id);
    return c.json({ ok: true });
  });

  app.put("/api/findings/:id/dismissed", async (c) => {
    const id = c.req.param("id");
    if (!FINDING_ID.test(id)) return c.json({ error: "Unknown finding" }, 404);
    const ok = await service.setDismissed(id, true);
    return ok ? c.json({ ok: true }) : c.json({ error: "Unknown finding" }, 404);
  });

  app.delete("/api/findings/:id/dismissed", async (c) => {
    const id = c.req.param("id");
    if (!FINDING_ID.test(id)) return c.json({ error: "Unknown finding" }, 404);
    const ok = await service.setDismissed(id, false);
    return ok ? c.json({ ok: true }) : c.json({ error: "Unknown finding" }, 404);
  });

  app.post("/api/client-errors", async (c) => {
    const body = clientErrorSchema.safeParse(await c.req.json().catch(() => null));
    if (!body.success) return c.json({ error: "Expected { operation, message, stack }" }, 400);
    const { operation, message, stack } = body.data;
    reportError("browser", message, { operation, stack });
    return c.json({ ok: true });
  });

  app.get("/api/events", (c) => {
    const workspace = c.req.query("workspace") ?? "global";
    if (!WORKSPACE_ID.test(workspace) || !service.hasWorkspace(workspace)) {
      return c.json({ error: "Unknown workspace" }, 404);
    }
    return streamSSE(c, async (stream) => {
      let wake: (() => void) | null = null;
      let pending = false;
      const unsubscribe = service.subscribe(() => {
        pending = true;
        wake?.();
      }, workspace);
      stream.onAbort(() => {
        unsubscribe();
        wake?.();
      });
      await stream.writeSSE({ event: "ready", data: "" });
      while (!stream.aborted) {
        if (!pending) {
          await new Promise<void>((resolve) => {
            const timer = setTimeout(resolve, HEARTBEAT_MS);
            wake = () => {
              clearTimeout(timer);
              resolve();
            };
          });
          wake = null;
        }
        if (stream.aborted) break;
        if (pending) {
          pending = false;
          await stream.writeSSE({ event: "changed", data: "" });
        } else {
          await stream.writeSSE({ event: "ping", data: "" });
        }
      }
      unsubscribe();
    });
  });

  app.all("/api/*", (c) => c.json({ error: "Not found" }, 404));

  if (staticRoot !== null) {
    app.use("/assets/*", async (c, next) => {
      await next();
      c.header("Cache-Control", "public, max-age=31536000, immutable");
    });
    app.use("*", serveStatic({ root: staticRoot }));
  } else {
    app.get("*", (c) =>
      c.text(
        `Skill Atlas API is running. No built UI was found.\nRun "pnpm build", or "pnpm dev" for the dev UI.`,
      ),
    );
  }

  return app;
}
