// Agent runs: one row per model call made through the prompt registry. Written by the callers in src/classify/run.ts, read by the API.
// Storage and queries live in src/data/inference; this file shapes the API rows, carries the end-of-run waker and keeps the runs
// of a round of calls (inRound) to write them together.
import type { AgentRun, AgentRunDetail, AgentRunFilter, AgentRunPage, AgentRunTool, ItemRef, ItemShown, RateBucket, Rates, RefusalBreakdown, RefusalGroup, RefusalWindow } from "../../web/src/api/types.ts";
import * as inference from "../data/inference/index.ts";
import type { HiddenRepos, RunEnd as ModuleRunEnd, RunRecord, RunRow, RunStart as ModuleRunStart } from "../data/inference/index.ts";
import { loadShown } from "../data/mirror/index.ts";
import { loadRunnerNames, loadRunnersByLabel } from "../data/runners/index.ts";
import { runnerLabelFor } from "../remote/runner-label.ts";
import { scrub } from "../runner/scrub.ts";
import type { Outcome } from "../remote/calls.ts";
import { scrubError } from "./text.ts";
import { WriteBatch } from "./batch.ts";
import type { Db } from "../db/index.ts";
import { AsyncLocalStorage } from "node:async_hooks";

export { MAX_ITEM_REFS, RUN_KEEP_MS, TEXT_KEEP_MS, packText, unpackText } from "../data/inference/index.ts";

export type RunStart = ModuleRunStart;
export type RunEnd = Omit<ModuleRunEnd, "id">;

const endWakers = new Set<() => void>();
/** Calls `f` when a run of this process ends (a slot may be free); returns the way to stop listening. */
export function onRunEnd(f: () => void): () => void {
  endWakers.add(f);
  return () => void endWakers.delete(f);
}
const runEnded = (): void => { for (const f of [...endWakers]) f(); };

/** A prompt in its stored form (scrubbed, cut and compressed), for a caller that builds it before a write transaction. */
export const packPrompt = (prompt: string): Uint8Array => inference.packPrompt(prompt, scrub);

const starts = new WriteBatch<RunStart, number>((db, rows) => inference.openRuns(db, rows, scrub));
const ends = new WriteBatch<ModuleRunEnd, void>(async (db, rows) => {
  // Of two ends of one run the first counts, as it would written alone.
  await inference.finishRuns(db, [...rows].reverse(), scrub);
  return rows.map(() => undefined);
});

/** Inserts the running row, its item refs and its prompt text; runs begun side by side share one write. */
export async function insertRun(db: Db, s: RunStart): Promise<number> {
  return await starts.add(db, s);
}

export async function finishRun(db: Db, id: number, e: RunEnd): Promise<void> {
  await ends.add(db, { ...e, id });
  setImmediate(runEnded); // after the caller's own follow-up claim, which gets the freed slot first
}

/**
 * Ends the run that a remote call's lease opened, from the outcome its caller read: done with the reply, the whole call's tokens
 * (subagents included) and the harness's cost, or failed with the call's error. A run that already ended is left as it is.
 */
export async function finishCallRun(db: Db, o: Outcome, summary?: string): Promise<void> {
  const e = callRunEnd(o, summary);
  if (e) await finishRun(db, e.id, e);
}

/**
 * finishCallRun with `also`, the caller's row writes that go with it (a turn's record of its reply, src/task/session.ts), in one
 * write: on Postgres one round trip.
 */
export async function finishCallRunWith(db: Db, o: Outcome, also: inference.RowWrites): Promise<void> {
  const e = callRunEnd(o);
  await inference.finishRuns(db, e ? [e] : [], scrub, also);
  if (e) setImmediate(runEnded);
}

/** The end of the run that a remote call's lease opened, from the outcome its caller read; null when it opened none. */
function callRunEnd(o: Outcome, summary?: string): ModuleRunEnd | null {
  if (o.state === "unclaimed" || o.runId === null) return null;
  if (o.state === "failed") return { id: o.runId, state: "failed", ...(o.tokens && { tokens: o.tokens }), error: scrubError(o.error), summary: "failed" };
  const parts = o.byModel ? Object.values(o.byModel) : [o.usage];
  const sum = (k: "input" | "output" | "cacheRead" | "cacheWrite") => parts.reduce((a, u) => a + u[k], 0);
  return {
    id: o.runId, state: "done", tokens: { input: sum("input"), output: sum("output"), cacheRead: sum("cacheRead"), cacheWrite: sum("cacheWrite") }, costUsd: o.costUsd,
    summary: summary ?? (o.turns !== null ? `answered in ${o.turns} turns` : "answered"), output: o.text,
  };
}

export type { RunRecord };

/**
 * A round of model calls (src/classify/run.ts askJev): the runs of the calls that ended in it, kept until they are written together.
 * `writing` is the write under way, `error` the first a write threw, `closed` set once the round's last write went out.
 */
type Round = { db: Db; recs: RunRecord[]; flushAt: number; writing: Promise<unknown> | null; error: { e: unknown } | null; closed: boolean };
const rounds = new AsyncLocalStorage<Round>();

/** Runs written together at most: a round that holds this many writes them before it holds another. */
export const ROUND_FLUSH_AT = 100;

/** Writes the runs the round holds, after its write under way; resolves to this write's error, also kept as the round's. */
const flushNow = (r: Round): Promise<{ e: unknown } | null> => {
  const recs = r.recs.splice(0);
  const prev = r.writing ?? Promise.resolve();
  const p = prev.then(async (): Promise<{ e: unknown } | null> => {
    if (!recs.length) return null;
    try {
      await inference.recordRuns(r.db, recs, scrub);
      return null;
    } catch (e) {
      r.error ??= { e };
      return { e };
    }
  });
  r.writing = p;
  void p.then(() => { if (r.writing === p) r.writing = null; });
  return p;
};

/**
 * Runs `fn` as one round of model calls on `db`: the runs of the calls that end in it (recordRun) are written together, once
 * `flushAt` of them are held and when `fn` ends, so the round costs a write per `flushAt` calls instead of writes per call. A round
 * inside another on the same handle joins it. When `fn` succeeds, the first failed write of the round is thrown after its last write.
 */
export async function inRound<T>(db: Db, fn: () => Promise<T>, o: { flushAt?: number } = {}): Promise<T> {
  const open = rounds.getStore();
  if (open?.db === db && !open.closed) return await fn();
  const r: Round = { db, recs: [], flushAt: o.flushAt ?? ROUND_FLUSH_AT, writing: null, error: null, closed: false };
  let out: T;
  try {
    out = await rounds.run(r, fn);
  } finally {
    await flushNow(r);
    r.closed = true;
  }
  if (r.error) throw r.error.e;
  return out;
}

/**
 * The runs the round on `db` holds, taken out of it once its write under way has ended, for a caller that writes them in a write of
 * its own with the round's other results (triage saveJevChunk). None outside a round. A failed earlier write of the round is not thrown here:
 * inRound throws it when the round ends.
 */
export async function takeRound(db: Db): Promise<RunRecord[]> {
  const r = rounds.getStore();
  if (r?.db !== db || r.closed) return [];
  await r.writing;
  return r.recs.splice(0);
}

/**
 * Records a call that ended: inside a round (inRound) the run is held for the round's next write, or with `now` the round writes
 * what it holds at once (for a reader of the stored runs that follows; only that write's failure is thrown); outside one, or after
 * its round ended, it is written at once, in one statement on Postgres.
 */
export async function recordRun(db: Db, rec: RunRecord, o: { now?: boolean } = {}): Promise<void> {
  const r = rounds.getStore();
  if (r?.db !== db || r.closed) {
    await inference.recordRuns(db, [rec], scrub);
    return;
  }
  // A round holds at most `flushAt` runs: one more writes those it holds.
  if (!o.now && r.recs.length >= r.flushAt) void flushNow(r);
  r.recs.push(rec);
  if (o.now) {
    const failed = await flushNow(r);
    if (failed) throw failed.e;
  }
}

/** The latest progress line of a running call. */
export async function setRunProgress(db: Db, id: number, line: string): Promise<void> {
  await inference.setRunProgress(db, [{ id, line }]);
}

/** Marks running rows as failed: all of them, or those of one job. Used when the process that made the calls is gone. */
export async function failRunning(db: Db, reason: string, jobId?: number): Promise<number> {
  return await inference.failRunning(db, reason, jobId === undefined ? undefined : { jobId });
}

// ---- reading -----------------------------------------------------------------

type Retries = Awaited<ReturnType<typeof inference.loadRetries>>;

type Names = Awaited<ReturnType<typeof loadRunnerNames>>;

/** The label of the Task Runner that ran a call, as `reader` may see it (runnerLabelFor). */
function runnerOf(r: RunRow, names: Names, reader: string | null): string | undefined {
  const n = r.tokenId === null ? undefined : names.get(r.tokenId);
  return (n && runnerLabelFor(n, reader)) ?? undefined;
}

/** `via` and `refusal` go to staff only. */
function toRun(r: RunRow, shown: Map<string, ItemShown>, staff: boolean, retries: Retries = new Map(), names: Names = new Map(), reader: string | null = null): AgentRun {
  const none: ItemShown = { kind: null, state: null, title: null };
  return {
    id: r.id, jobId: r.jobId, step: r.step, stage: r.stage, promptId: r.promptId, promptVersion: r.promptVersion,
    provider: r.provider, model: r.model,
    items: r.items.map((x) => ({ ...x, ...(shown.get(`${x.repo}#${x.number}`) ?? none) })), itemCount: r.itemCount, state: r.state, startedAt: r.startedAt, endedAt: r.endedAt,
    inputTokens: r.tokens.input, outputTokens: r.tokens.output, cacheReadTokens: r.tokens.cacheRead, cacheWriteTokens: r.tokens.cacheWrite, costUsd: r.costUsd, summary: r.summary,
    ...(staff && r.userLogin && { via: { login: r.userLogin, harness: r.harness ?? "", model: r.reportedModel ?? "", ...(runnerOf(r, names, reader) !== undefined && { runner: runnerOf(r, names, reader) }) } }),
    ...(staff && r.refusal && { refusal: { outcome: r.refusal, retry: retries.get(r.id) ?? null } }),
    ...(r.state === "running" && r.progress && { progress: r.progress }),
  };
}

const shownOf = async (db: Db, runs: RunRow[]): Promise<Map<string, ItemShown>> => await loadShown(db, [...new Map(runs.flatMap((r) => r.items).map((x) => [`${x.repo}#${x.number}`, x as ItemRef])).values()]);

export class RunQueryError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

const namesOf = async (db: Db, runs: RunRow[], staff: boolean): Promise<Names> => (staff ? await loadRunnerNames(db, runs.flatMap((r) => (r.tokenId === null ? [] : [r.tokenId]))) : new Map());

const STEP_RE = /^[a-z0-9][a-z0-9-]{0,47}$/;
const LOGIN_RE = /^[A-Za-z0-9][A-Za-z0-9-]{0,38}(\[bot\])?$/;
// A runner label (RUNNER_LABEL_MAX in src/dash/api/runners.ts): no control characters.
const RUNNER_RE = /^[^\u0000-\u001f\u007f]{1,64}$/;
const REPO_RE = /^[A-Za-z0-9._-]{1,100}$/;
const CURSOR_RE = /^[1-9][0-9]{0,15}$/;
export const AGENT_PAGE_DEFAULT = 50, AGENT_PAGE_MAX = 200;

/** Newest first, keyset on id: a page costs index reads proportional to its size, however many runs exist. */
/**
 * Newest first, keyset on id: a page costs index reads proportional to its size, however many runs exist. `reader`: the signed-in login,
 * who sees their own Task Runners' labels as they are.
 */
export async function listRuns(db: Db, f: AgentRunFilter, hidden: HiddenRepos = [], staff = false, nowMs: number = Date.now(), reader: string | null = null): Promise<AgentRunPage> {
  if (f.state !== undefined && !["running", "done", "failed", "finished", "recent"].includes(f.state)) throw new RunQueryError(400, "unknown state");
  if (f.person !== undefined && !LOGIN_RE.test(f.person)) throw new RunQueryError(400, "bad person");
  if (f.runner !== undefined && !RUNNER_RE.test(f.runner)) throw new RunQueryError(400, "bad runner");
  if (f.step !== undefined && !STEP_RE.test(f.step)) throw new RunQueryError(400, "bad step");
  if (f.repo !== undefined && !REPO_RE.test(f.repo)) throw new RunQueryError(400, "bad repo");
  if (f.cursor !== undefined && !CURSOR_RE.test(f.cursor)) throw new RunQueryError(400, "bad cursor");
  if (f.limit !== undefined && (!Number.isInteger(f.limit) || f.limit < 1 || f.limit > AGENT_PAGE_MAX)) throw new RunQueryError(400, `limit must be a whole number from 1 to ${AGENT_PAGE_MAX}`);
  if (f.window !== undefined && !WINDOWS.includes(f.window)) throw new RunQueryError(400, "window must be 24h, 7d or 30d");
  // Which runs a safety filter declined says something about their errors: viewers see neither.
  if ((f.refused || f.window !== undefined) && !staff) throw new RunQueryError(403, "operators and maintainers only");
  // Who ran a call is shown to staff only, so viewers cannot filter by it either.
  if ((f.person !== undefined || f.runner !== undefined) && !staff) throw new RunQueryError(403, "operators and maintainers only");
  const { window, runner, ...rest } = f;
  // A runner filter keeps the Task Runners of that label the reader may see the label of; none: no runs.
  const tokenIds = runner === undefined ? undefined : (await loadRunnersByLabel(db, runner, f.person)).filter((n) => runnerLabelFor(n, reader) !== null).map((n) => n.id);
  if (tokenIds !== undefined && !tokenIds.length) return { runs: [], nextCursor: null };
  const { rows, nextCursor } = await inference.listRuns(db, { ...rest, limit: f.limit ?? AGENT_PAGE_DEFAULT, ...(window && { since: sinceOf(window, nowMs) }), ...(tokenIds && { tokenIds }) }, { hidden, staff });
  const [shown, retries, names] = await db.together(() => Promise.all([shownOf(db, rows), staff ? inference.loadRetries(db, rows.filter((r) => r.refusal !== null)) : Promise.resolve(new Map() as Retries), namesOf(db, rows, staff)]));
  return { runs: rows.map((x) => toRun(x, shown, staff, retries, names, reader)), nextCursor };
}

const WINDOWS: readonly RefusalWindow[] = ["24h", "7d", "30d"];
const WINDOW_MS: Record<RefusalWindow, number> = { "24h": 24 * 3600_000, "7d": 7 * 24 * 3600_000, "30d": 30 * 24 * 3600_000 };
const sinceOf = (w: RefusalWindow, nowMs: number): string => new Date(nowMs - WINDOW_MS[w]).toISOString();

/** The refused runs of the last `window` counted per prompt, repo, model and Task Runner user, most first: where refusals share a cause. Staff only. */
export async function refusals(db: Db, window: unknown, hidden: HiddenRepos = [], nowMs: number = Date.now()): Promise<RefusalBreakdown> {
  if (!WINDOWS.includes(window as RefusalWindow)) throw new RunQueryError(400, "window must be 24h, 7d or 30d");
  const w = window as RefusalWindow;
  const counts = await inference.loadRefusalCounts(db, sinceOf(w, nowMs), { hidden, staff: true });
  const by = (key: (c: (typeof counts)[number]) => string | null): RefusalGroup[] => {
    const m = new Map<string | null, RefusalGroup>();
    for (const c of counts) {
      const g = m.get(key(c)) ?? m.set(key(c), { key: key(c), n: 0, failed: 0 }).get(key(c))!;
      g.n += c.n;
      if (c.refusal === "failed") g.failed += c.n;
    }
    return [...m.values()].sort((a, b) => b.n - a.n || String(a.key).localeCompare(String(b.key)));
  };
  const total = counts.reduce((s, c) => s + c.n, 0);
  return {
    window: w, total, failed: counts.reduce((s, c) => s + (c.refusal === "failed" ? c.n : 0), 0), capped: total >= inference.REFUSAL_COUNT_MAX,
    byPrompt: by((c) => c.promptId), byRepo: by((c) => c.repo), byModel: by((c) => c.model), byLogin: by((c) => c.login),
  };
}

/** A run that touches a hidden repo is not found; prompt and output text go only to `texts` viewers (operators). */
export async function getRun(db: Db, id: unknown, view: { hidden?: HiddenRepos; texts?: boolean; reader?: string } = { texts: true }): Promise<AgentRunDetail> {
  if (typeof id !== "number" || !Number.isInteger(id) || id < 1) throw new RunQueryError(400, "not a run id");
  const staff = view.texts === true;
  const detail = await inference.loadRun(db, id, { hidden: view.hidden ?? [], staff });
  if (!detail) throw new RunQueryError(404, `no agent run ${id}`);
  // Tool arguments carry file paths and patch text: like the prompt, for operators only.
  const tools: AgentRunTool[] = detail.tools.map((t) => ({ seq: t.seq, tool: t.tool, args: t.args, resultBytes: t.resultBytes, isError: t.isError, startedAt: t.startedAt, endedAt: t.endedAt, check: null }));
  const [shown, retries, names] = await db.together(() => Promise.all([shownOf(db, [detail.run]), staff && detail.run.refusal ? inference.loadRetries(db, [detail.run]) : Promise.resolve(new Map() as Retries), namesOf(db, [detail.run], staff)]));
  const run = toRun(detail.run, shown, staff, retries, names, view.reader ?? null);
  if (!view.texts) return { ...run, prompt: null, output: null, error: detail.run.error ? "failed" : null, tools, textsHidden: true };
  return { ...run, prompt: inference.unpackText(detail.prompt), output: inference.unpackText(detail.output), error: detail.run.error, tools };
}

/** The tool uses of a run in order. */
export async function runTools(db: Db, runId: number): Promise<AgentRunTool[]> {
  return (await getRun(db, runId, { texts: true })).tools;
}

// ---- rates ---------------------------------------------------------------------

/** Model calls per step in hourly (24h) or daily (7d) buckets ending now (UTC): calls, the items they covered, and failed calls. Steps with no call are left out. */
export async function rates(db: Db, window: unknown, nowMs: number = Date.now(), hidden: HiddenRepos = []): Promise<Rates> {
  if (window !== "24h" && window !== "7d") throw new RunQueryError(400, "window must be 24h or 7d");
  const hourly = window === "24h", step = hourly ? 3600_000 : 86_400_000, n = hourly ? 24 : 7;
  const end = Math.floor(nowMs / step) * step + step;
  const start = end - n * step;
  const from = new Date(start).toISOString(), to = new Date(end).toISOString();
  // The hour or day an ISO time falls in: its leading characters, completed to the bucket's start time by `bucketKey`.
  const prefix = hourly ? 13 : 10;
  const bucketKey = (b: string) => hourly ? `${b}:00:00.000Z` : `${b}T00:00:00.000Z`;
  const keys = Array.from({ length: n }, (_, i) => new Date(start + i * step).toISOString());

  const byStep = new Map<string, Map<string, RateBucket>>();
  const bucketsOf = (s: string) => byStep.get(s) ?? (byStep.set(s, new Map(keys.map((t) => [t, { t, items: 0, runs: 0, failed: 0 }]))), byStep.get(s)!);
  for (const r of await inference.loadRunBuckets(db, { from, to, prefixLen: prefix, vis: { hidden, staff: false } })) {
    const b = bucketsOf(r.step).get(bucketKey(r.bucket));
    if (b) { b.runs = r.runs; b.items = r.items; b.failed = r.failed; }
  }
  // Loaded here: steps.ts imports modules that import the model-call code, which imports this file.
  const steps = await (await import("../runner/steps.ts")).loadSteps();
  const stages = [...byStep.keys()].map((s) => ({ step: s, title: steps.get(s)?.title ?? s, buckets: [...bucketsOf(s).values()] }))
    .sort((a, b) => (steps.get(a.step)?.stage ?? 99) - (steps.get(b.step)?.stage ?? 99) || a.step.localeCompare(b.step));
  return { window, bucket: hourly ? "hour" : "day", stages };
}

// ---- retention -----------------------------------------------------------------

/** Drops prompt and output text and tool uses with their runs after RUN_KEEP_MS (ten years). */
export async function pruneRuns(db: Db, nowMs: number = Date.now()): Promise<{ texts: number; runs: number }> {
  return await inference.pruneRuns(db, nowMs);
}
