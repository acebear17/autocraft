// A task tool's reply while it runs (POST /mcp/task/<server>). Claude Code ends a tool call that sends no response or progress
// for a few minutes, while a build in the workspace can run longer: a request that names a progress token and accepts an event
// stream gets one MCP progress notification per tick, as Streamable HTTP server-sent events, then the result as the last event.
// Without both, the reply is plain JSON, with whitespace ticks that keep the connection open.

/** The part of a ServerResponse the waiter writes to. */
export type WaiterResponse = {
  headersSent: boolean; writableEnded: boolean;
  writeHead(status: number, headers: Record<string, string | string[]>): unknown;
  write(chunk: string): unknown;
  end(chunk?: string): unknown;
  on(event: "close", f: () => void): unknown;
};

export type ProgressToken = string | number;

/** The progress token a JSON-RPC request asks for (`params._meta.progressToken`), or undefined. */
export function progressTokenOf(msg: unknown): ProgressToken | undefined {
  const meta = (msg as { params?: { _meta?: { progressToken?: unknown } } } | null)?.params?._meta;
  const t = meta?.progressToken;
  return typeof t === "string" || (typeof t === "number" && Number.isFinite(t)) ? t : undefined;
}

/** Whether the request's Accept header takes an event stream. */
export const acceptsEvents = (accept: string | string[] | undefined): boolean => (Array.isArray(accept) ? accept.join(",") : accept ?? "").includes("text/event-stream");

const sseEvent = (body: unknown): string => `event: message\ndata: ${JSON.stringify(body)}\n\n`;

/**
 * The waiter of one tool request: `opts.signal` aborts when the client leaves, `opts.tick` is called while the tool runs, and
 * `send` writes the reply. With `token`, the first tick opens an event stream and each tick sends a progress notification;
 * a reply before any tick is plain JSON. `headers(type)` gives the response headers for a content type.
 */
export function toolWaiter(res: WaiterResponse, headers: (contentType: string) => Record<string, string | string[]>, token?: ProgressToken): { opts: { signal: AbortSignal; tick: () => void }; send: (body: unknown) => void } {
  const ac = new AbortController();
  res.on("close", () => { if (!res.writableEnded) ac.abort(); });
  let ticks = 0, stream = false;
  const tick = (): void => {
    if (res.writableEnded) return;
    ticks++;
    if (token === undefined) {
      if (!res.headersSent) res.writeHead(200, headers("application/json; charset=utf-8"));
      res.write(" ");
      return;
    }
    if (!res.headersSent) {
      res.writeHead(200, headers("text/event-stream"));
      stream = true;
    }
    res.write(sseEvent({ jsonrpc: "2.0", method: "notifications/progress", params: { progressToken: token, progress: ticks, message: "the tool is still running" } }));
  };
  const send = (body: unknown): void => {
    if (res.writableEnded) return;
    if (stream) return void res.end(sseEvent(body));
    if (!res.headersSent) res.writeHead(200, headers("application/json; charset=utf-8"));
    res.end(JSON.stringify(body));
  };
  return { opts: { signal: ac.signal, tick }, send };
}
