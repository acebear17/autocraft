// A long task tool call over MCP sends progress while it runs, so the harness does not end it for silence, and its result
// comes last on the same stream; a request without a progress token gets plain JSON.
import { test } from "node:test";
import assert from "node:assert/strict";
import { acceptsEvents, progressTokenOf, toolWaiter, type WaiterResponse } from "../src/dash/mcp/progress.ts";

function fakeRes(): WaiterResponse & { type: () => string; body: () => string } {
  let type = "", body = "";
  const r = {
    headersSent: false, writableEnded: false,
    writeHead(_s: number, h: Record<string, string | string[]>) { r.headersSent = true; type = String(h["content-type"]); },
    write(c: string) { body += c; },
    end(c?: string) { body += c ?? ""; r.writableEnded = true; },
    on() {},
    type: () => type, body: () => body,
  };
  return r;
}

const events = (body: string): unknown[] => body.split("\n\n").filter((e) => e.startsWith("event: message\ndata: ")).map((e) => JSON.parse(e.slice("event: message\ndata: ".length)));

test("a tool call that asked for progress gets progress events while it runs, then its result", () => {
  const msg = { jsonrpc: "2.0", id: 7, method: "tools/call", params: { name: "shell", arguments: {}, _meta: { progressToken: "p1" } } };
  assert.ok(acceptsEvents("application/json, text/event-stream"));
  const res = fakeRes();
  const w = toolWaiter(res, (t) => ({ "content-type": t }), progressTokenOf(msg));
  w.opts.tick();
  w.opts.tick();
  w.send({ jsonrpc: "2.0", id: 7, result: { content: [{ type: "text", text: "exited 0" }] } });
  assert.equal(res.type(), "text/event-stream");
  const got = events(res.body()) as { method?: string; params?: { progressToken: string; progress: number }; id?: number }[];
  const progress = got.filter((e) => e.method === "notifications/progress");
  assert.equal(progress.length, 2);
  assert.ok(progress.every((e) => e.params?.progressToken === "p1") && progress[1]!.params!.progress > progress[0]!.params!.progress);
  assert.equal(got.at(-1)?.id, 7);
});

test("without a progress token the reply stays JSON", () => {
  const res = fakeRes();
  const w = toolWaiter(res, (t) => ({ "content-type": t }), progressTokenOf({ params: {} }));
  w.opts.tick();
  w.send({ id: 1, result: {} });
  assert.match(res.type(), /application\/json/);
  assert.deepEqual(JSON.parse(res.body()), { id: 1, result: {} });
});
