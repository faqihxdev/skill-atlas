import type * as z from "zod/mini";
import {
  atlasSchema,
  chatActionSchema,
  chatDeltaSchema,
  chatErrorSchema,
  chatResultSchema,
  chatSessionSchema,
  chatStatusSchema,
  fileContentSchema,
  searchResponseSchema,
  type Atlas,
  type ChatAction,
  type ChatDelta,
  type ChatRequest,
  type ChatResult,
  type ChatStatus,
  type FileContent,
  type SearchResponse,
} from "../../../shared/atlas.ts";
import { workspaceQuery } from "../state/workspace.ts";

export class HttpError extends Error {
  constructor(
    url: string,
    readonly status: number,
  ) {
    // Strip query parameters so search terms never reach logs via error messages.
    const pathname = url.split("?")[0] ?? url;
    super(`${pathname} answered ${status}`);
  }
}

async function getJson<Schema extends z.ZodMiniType>(
  url: string,
  schema: Schema,
  signal?: AbortSignal,
): Promise<z.infer<Schema>> {
  const response = await fetch(url, {
    headers: { Accept: "application/json" },
    ...(signal ? { signal } : {}),
  });
  if (!response.ok) throw new HttpError(url, response.status);
  return schema.parse(await response.json());
}

async function send(
  method: "POST" | "PUT" | "DELETE",
  url: string,
  body?: unknown,
): Promise<Response> {
  const response = await fetch(url, {
    method,
    headers: { "Content-Type": "application/json", "X-Skill-Atlas": "1" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  if (!response.ok) throw new HttpError(url, response.status);
  return response;
}

/** A failure whose message the server wrote for the owner. */
export class AskFailure extends Error {}

/** Reads `event:` and `data:` frames from a server-sent event stream until it ends. */
async function* readEvents(body: ReadableStream<Uint8Array>): AsyncGenerator<{
  event: string;
  data: string;
}> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return;
    buffer += decoder.decode(value, { stream: true }).replaceAll("\r\n", "\n");
    let end = buffer.indexOf("\n\n");
    while (end !== -1) {
      const frame = buffer.slice(0, end);
      buffer = buffer.slice(end + 2);
      let event = "message";
      const data: string[] = [];
      for (const line of frame.split("\n")) {
        if (line.startsWith("event:")) event = line.slice(6).trim();
        else if (line.startsWith("data:")) data.push(line.slice(5).replace(/^ /, ""));
      }
      yield { event, data: data.join("\n") };
      end = buffer.indexOf("\n\n");
    }
  }
}

interface ChatStreamHandlers {
  onSession: (sessionId: string) => void;
  onStatus: (status: ChatStatus) => void;
  onDelta: (delta: ChatDelta) => void;
  /** The stream reads on once this resolves. */
  onAction: (action: ChatAction) => Promise<void>;
}

async function chat(
  request: ChatRequest,
  signal: AbortSignal,
  handlers: ChatStreamHandlers,
): Promise<ChatResult> {
  const response = await fetch("/api/chat", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "text/event-stream",
      "X-Skill-Atlas": "1",
    },
    body: JSON.stringify(request),
    signal,
  });
  if (!response.ok || !response.body) {
    const body: unknown = await response.json().catch(() => null);
    const message =
      typeof body === "object" && body !== null && "error" in body && typeof body.error === "string"
        ? body.error
        : "The local server did not answer.";
    throw new AskFailure(message);
  }
  for await (const { event, data } of readEvents(response.body)) {
    if (event === "session")
      handlers.onSession(chatSessionSchema.parse(JSON.parse(data)).sessionId);
    else if (event === "status") handlers.onStatus(chatStatusSchema.parse(JSON.parse(data)));
    else if (event === "delta") handlers.onDelta(chatDeltaSchema.parse(JSON.parse(data)));
    else if (event === "action") await handlers.onAction(chatActionSchema.parse(JSON.parse(data)));
    else if (event === "result") return chatResultSchema.parse(JSON.parse(data));
    else if (event === "error") {
      throw new AskFailure(chatErrorSchema.parse(JSON.parse(data)).message);
    }
  }
  throw new AskFailure("The local server stopped before the agent answered.");
}

function fileQuery(nodeId: string, path: string, workspace?: string): string {
  return new URLSearchParams({
    node: nodeId,
    path,
    ...(workspace && workspace !== "global" ? { workspace } : {}),
  }).toString();
}

export const api = {
  atlas: (signal?: AbortSignal): Promise<Atlas> =>
    getJson(`/api/atlas${workspaceQuery()}`, atlasSchema, signal),
  file: (nodeId: string, path: string, workspace?: string): Promise<FileContent> =>
    getJson(`/api/file?${fileQuery(nodeId, path, workspace)}`, fileContentSchema),
  search: (query: string, workspace: string, signal?: AbortSignal): Promise<SearchResponse> =>
    getJson(
      `/api/search?${new URLSearchParams({ q: query, workspace }).toString()}`,
      searchResponseSchema,
      signal,
    ),
  chat,
  closeChat: async (sessionId: string): Promise<void> =>
    void (await send("DELETE", `/api/chat/${encodeURIComponent(sessionId)}`)),
  rescan: async (): Promise<void> => void (await send("POST", "/api/rescan")),
  setDismissed: async (findingId: string, dismissed: boolean): Promise<void> =>
    void (await send(
      dismissed ? "PUT" : "DELETE",
      `/api/findings/${encodeURIComponent(findingId)}/dismissed`,
    )),
};
