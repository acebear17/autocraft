// Tool uses of a model call, read from the `claude -p` event stream (or reported by a remote call's helper) and stored per agent run (agent_run_tools).
// Arguments are scrubbed and capped; results are never stored, only their size.
import { scrub } from "../runner/scrub.ts";
import type { Db } from "../db/index.ts";
import { saveTools as saveToolRows, type ToolRow } from "../data/inference/index.ts";

export const TOOL_ARGS_MAX = 4000;

type Block = { type?: string; id?: string; name?: string; input?: unknown; tool_use_id?: string; content?: unknown; is_error?: boolean };
type Event = { type?: string; message?: { content?: unknown } };
export type ToolUse = { id: string; name: string; args: string; resultBytes: number | null; isError: boolean };
/** Arrival time of a stream line, by tool_use id, for streamed output. */
export type ToolClock = { start: Map<string, string>; end: Map<string, string> };

const sizeOf = (c: unknown): number => {
  if (typeof c === "string") return Buffer.byteLength(c);
  if (Array.isArray(c)) return c.reduce((n: number, b: { text?: unknown }) => n + (typeof b?.text === "string" ? Buffer.byteLength(b.text) : Buffer.byteLength(JSON.stringify(b ?? null))), 0);
  return c === undefined || c === null ? 0 : Buffer.byteLength(JSON.stringify(c));
};

/** Tool uses in order, paired with their results by id. Accepts the event list of `--output-format json` or the lines of stream-json. */
export function toolUses(events: unknown): ToolUse[] {
  const list = Array.isArray(events) ? events as Event[] : [];
  const byId = new Map<string, ToolUse>();
  for (const e of list) {
    if (!Array.isArray(e?.message?.content)) continue;
    for (const b of e.message!.content as Block[]) {
      if (e.type === "assistant" && b?.type === "tool_use" && typeof b.id === "string" && typeof b.name === "string") {
        byId.set(b.id, { id: b.id, name: b.name, args: scrub(JSON.stringify(b.input ?? null)).slice(0, TOOL_ARGS_MAX), resultBytes: null, isError: false });
      } else if (e.type === "user" && b?.type === "tool_result" && typeof b.tool_use_id === "string") {
        const u = byId.get(b.tool_use_id);
        if (u) { u.resultBytes = sizeOf(b.content); u.isError = b.is_error === true; }
      }
    }
  }
  return [...byId.values()];
}

/** Records the arrival time of tool_use and tool_result blocks in one raw stream-json line. */
export function clockLine(clock: ToolClock, raw: string, at: string = new Date().toISOString()): void {
  if (!raw.startsWith("{") || !raw.includes("tool_")) return;
  try {
    const e = JSON.parse(raw) as Event;
    if (!Array.isArray(e.message?.content)) return;
    for (const b of e.message!.content as Block[]) {
      if (b?.type === "tool_use" && typeof b.id === "string") clock.start.set(b.id, at);
      else if (b?.type === "tool_result" && typeof b.tool_use_id === "string") clock.end.set(b.tool_use_id, at);
    }
  } catch { /* a partial or foreign line */ }
}

/** Stores the tool uses of a finished call. */
export async function saveTools(db: Db, runId: number, events: unknown, clock?: ToolClock): Promise<void> {
  const uses = toolUses(events);
  if (uses.length) await saveToolRows(db, rowsOf(uses, clock).map((r) => ({ ...r, runId })));
}

const MAX_REMOTE_TOOLS = 1000;
const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z$/;
const time = (v: unknown): string | null => (typeof v === "string" && ISO.test(v) ? v : null);

/**
 * The rows of the tool uses a remote call's helper reported (src/remote/protocol.ts SubmitTool), ready to store with the reply.
 * The helper's list is the one source: the lease's own tools (items, reference, workspace) appear in it as MCP tool uses.
 */
export function remoteToolRows(raw: unknown): Omit<ToolRow, "runId">[] {
  if (!Array.isArray(raw)) return [];
  const clock: ToolClock = { start: new Map(), end: new Map() };
  const uses: ToolUse[] = [];
  for (const t of raw.slice(0, MAX_REMOTE_TOOLS) as Record<string, unknown>[]) {
    if (!t || typeof t !== "object" || typeof t.name !== "string" || !t.name || typeof t.args !== "string") continue;
    const id = `#${uses.length}`;
    const args = scrub(t.args).slice(0, TOOL_ARGS_MAX);
    const bytes = typeof t.resultBytes === "number" && Number.isInteger(t.resultBytes) && t.resultBytes >= 0 ? t.resultBytes : null;
    uses.push({ id, name: t.name.slice(0, 100), args, resultBytes: bytes, isError: t.isError === true });
    const s = time(t.startedAt), e = time(t.endedAt);
    if (s) clock.start.set(id, s);
    if (e) clock.end.set(id, e);
  }
  return rowsOf(uses, clock);
}

/** Tool rows in order. */
function rowsOf(uses: ToolUse[], clock?: ToolClock): Omit<ToolRow, "runId">[] {
  return uses.map((u, i) => ({ seq: i + 1, tool: u.name, args: u.args, resultBytes: u.resultBytes, isError: u.isError, startedAt: clock?.start.get(u.id) ?? null, endedAt: clock?.end.get(u.id) ?? null, checkId: null }));
}
