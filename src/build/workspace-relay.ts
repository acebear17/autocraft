// The relay between a session's workspace tools and the process that serves the workspace. The dashboard queues each tool
// call as a workspace_calls row and waits for its result; the job process waiting on the remote call (awaitCall), or with the
// setting workspace_tool_host `pool` the holder of the workspace's serve lease (src/build/workspace-host.ts), claims the rows
// and runs them on its WorkspaceSession, which settles each row (state and result). The rows are the record a resume reads; the wake only
// shortens the waits. On Postgres both sides wake on NOTIFY and poll slowly behind it; on SQLite both poll at the model
// queue's interval. workspace_calls is in no change topic, so the relay's writes never wake the planner.
import { holderId, mayTakeOver } from "./holder.ts";
import { allocation } from "../agents/call.ts";
import type { Db, Subscription } from "../db/index.ts";
import {
  addWorkspaceCalls, claimToolCalls, countKeptImages, loadBoundWorkspace, loadCallPoll, loadFailedRunOf, loadRunningCalls, loadRunShells, loadWorkspaceCallSince, markCalls, pruneWorkspaceImageBatch, queueToolCall,
  refuseQueuedCalls, settleToolCall, stubbedImages, stubImages as stubRows,
} from "../data/build/index.ts";
import { scaled } from "../remote/time-scale.ts";
import { assertFence, isFenced } from "../db/fence.ts";
import { guardedApi, inClusterApi } from "./kube-api.ts";
import type { WorkspaceCallRow } from "../data/build/types.ts";
import { OWN_CALLS, WAIT_LIMIT, WorkspaceSession, type ClaimedRow, type ToolImage, type WorkspaceToolResult } from "./workspace-tools.ts";
import { CALL_GRACE_MS, capJson, cleanOutput, isWorkspaceInfra } from "./workspaces.ts";
import { INFRA_LAYERS, type InfraLayer } from "../task/contract.ts";
import { retryRows } from "../db/rows.ts";

/** Dashboard to job: a tool call was queued. Payload: the workspace id. */
export const CALL_CHANNEL = "workspace_call";
/** Job to dashboard: a tool call has its result. Payload: the workspace_calls id. */
export const REPLY_CHANNEL = "workspace_reply";

/** How often the waiting dashboard request calls `tick` (the HTTP layer writes a keep-alive byte). */
const TICK_MS = scaled(15_000);
/** The poll behind the wake on Postgres; while a side is not listening (connecting, or the connection failed) it polls at the model queue's interval. */
const SAFETY_POLL_MS = scaled(10_000);
/** A session's first images keep their bytes on the row, for the Workspaces page; later ones keep only type, size and hash. */
export const KEPT_IMAGES = 60;
/** Kept image bytes are dropped this long after their workspace ended. */
export const IMAGE_KEEP_MS = 30 * 24 * 3600_000;
/**
 * A call no job has taken this long after it was queued is refused: the job that serves the workspace is not running. The
 * helper counts an open tool call as progress up to the tool's own limit plus this long (TOOL_GRACE_MS in worker/autocraft.mjs).
 */
export const QUEUED_LIMIT_MS = scaled(5 * 60_000);
/** The relay's reads of a call's row that keep failing this long end its wait with their error; shorter failures are waited out. */
export const RELAY_READ_FAILURE_MS = scaled(2 * 60_000);

/** What the job runs a tool call on: a WorkspaceSession, or a stand-in in tests. */
export type ToolSession = Pick<WorkspaceSession, "call"> & Partial<Pick<WorkspaceSession, "stopShells" | "adoptSeedFetch" | "settlesRows">>;

/** A row a serve claimed: with what the claim knows (its start, the workspace's state then), the session need not read it again. */
type ClaimedCall = { id: number; tool: string; args: string; runId: number | null; startedAt?: string; workspaceState?: string | null };

const refusal = (why: string): WorkspaceToolResult => ({ text: `refused: ${why}`, isError: true });
const iso = (): string => new Date().toISOString();

/**
 * The workspace each remote call's tools use, as the dashboard last found it, so a later tool call of the call is queued without
 * looking it up again: a call's workspace never changes, and the queueing statement checks that it is still the call's and live.
 */
const boundIds = new Map<number, number>();
/** Calls whose workspace boundIds keeps; past it the oldest are dropped. */
const BOUND_IDS_KEPT = 2000;

/**
 * Queues tool call `name` of lease `lease` in its live workspace and wakes the job that serves it: one round trip on Postgres
 * once the dashboard knows the call's workspace, two for the call's first tool call. Null when the call has no live workspace.
 */
async function queueCall(db: Db, lease: { id: number; runId: number | null }, name: string, args: unknown): Promise<{ id: number; workspaceId: number } | null> {
  const row = { run_id: lease.runId, tool: name, args: JSON.stringify(args ?? {}), created_at: iso() };
  const known = boundIds.get(lease.id);
  if (known !== undefined) {
    const id = await queueToolCall(db, lease.id, known, row, CALL_CHANNEL);
    if (id !== null) return { id, workspaceId: known };
    boundIds.delete(lease.id);
  }
  const ws = await loadBoundWorkspace(db, lease.id);
  if (!ws || ws.id === known) return null;
  if (boundIds.size >= BOUND_IDS_KEPT) boundIds.delete(boundIds.keys().next().value!);
  boundIds.set(lease.id, ws.id);
  const id = await queueToolCall(db, lease.id, ws.id, row, CALL_CHANNEL);
  return id === null ? null : { id, workspaceId: ws.id };
}

/** Resolves a waiter early: `poke` before `wait` makes the next wait return at once. */
class Waker {
  #poked = false;
  #fire: (() => void) | null = null;
  poke(): void {
    this.#poked = true;
    this.#fire?.();
  }
  async wait(ms: number, signal?: AbortSignal): Promise<void> {
    if (!this.#poked && !signal?.aborted) {
      await new Promise<void>((resolve) => {
        const done = (): void => {
          clearTimeout(t);
          this.#fire = null;
          signal?.removeEventListener("abort", done);
          resolve();
        };
        const t = setTimeout(done, ms);
        this.#fire = done;
        signal?.addEventListener("abort", done, { once: true });
      });
    }
    this.#poked = false;
  }
}

/** Tool calls in a row, at the end of a model call, that the workspace's infrastructure failed before the call counts as the workspace having stopped. */
export const STOPPED_STREAK = 3;

/**
 * Whether the workspace stopped answering a model call whose tool calls, in order, are `rows`: its last STOPPED_STREAK calls
 * all failed in the workspace's infrastructure (the pod, the exec connection to it, or no job serving it; marked `infra` on the
 * row). Returns the last failure's text and the layer that failed, null when the workspace did not stop. The layer is always
 * `workspace`, also when every one of the calls' execs into the pod never started (rows marked `layer: "cluster"`): that layer's
 * check runs a command in the pod, so it sees an exec outage that the cluster's check (listing pods, an access review) passes.
 * fetch_dependencies calls that failed in AutoCraft's infrastructure are left out (they are dependencyFetchDown's), so they
 * neither make nor break a streak; a fetch that worked still breaks one.
 */
export function workspaceStopped(rows: readonly { tool?: string; result: string | null }[]): { text: string; layer: "workspace" } | null {
  const parsed = rows.map((r) => {
    try {
      const o = JSON.parse(r.result ?? "") as { infra?: unknown; text?: unknown };
      return { tool: r.tool, infra: o.infra === true && typeof o.text === "string" ? o.text : null };
    } catch {
      return { tool: r.tool, infra: null };
    }
  }).filter((r) => !(r.tool === "fetch_dependencies" && r.infra !== null));
  if (parsed.length < STOPPED_STREAK) return null;
  const tail = parsed.slice(-STOPPED_STREAK).map((r) => r.infra);
  if (!tail.every((t) => t !== null)) return null;
  return { text: tail.at(-1)!, layer: "workspace" };
}

/** workspaceStopped over the tool calls that model call `callId`'s own leases made in workspace `workspaceId`. */
export async function workspaceStoppedFor(db: Db, workspaceId: number, callId: number): Promise<{ text: string; layer: "workspace" } | null> {
  return workspaceStopped((await loadWorkspaceCallSince(db, workspaceId, callId, OWN_CALLS, { own: true })).stats);
}

/**
 * Whether the last fetch_dependencies call among a model call's tool calls `rows` (in order) failed in AutoCraft's
 * infrastructure (marked `infra` on the row, with the layer that failed): that layer and the call's text, else null. A fetch
 * that failed on the change's own account (cargo or pnpm refusing it) is none.
 */
export function dependencyFetchDown(rows: readonly { tool: string; result: string | null }[]): { layer: InfraLayer; text: string } | null {
  const last = rows.findLast((r) => r.tool === "fetch_dependencies");
  if (!last) return null;
  try {
    const o = JSON.parse(last.result ?? "") as { infra?: unknown; layer?: unknown; text?: unknown };
    if (o.infra !== true || typeof o.text !== "string") return null;
    const layer = (INFRA_LAYERS as readonly unknown[]).includes(o.layer) ? o.layer as InfraLayer : "workspace";
    return { layer, text: o.text };
  } catch {
    return null;
  }
}

/** dependencyFetchDown over the tool calls that model call `callId`'s own leases made in workspace `workspaceId`. */
export async function dependencyFetchDownFor(db: Db, workspaceId: number, callId: number): Promise<{ layer: InfraLayer; text: string } | null> {
  return dependencyFetchDown((await loadWorkspaceCallSince(db, workspaceId, callId, OWN_CALLS, { own: true })).stats);
}

/** The model-facing part of a settled row's result (the session's bookkeeping stays in the row). */
export function parseResult(text: string): WorkspaceToolResult {
  try {
    const o = JSON.parse(text) as WorkspaceToolResult;
    if (typeof o?.text === "string") {
      const images = Array.isArray(o.images) ? o.images.filter((i): i is ToolImage => typeof i?.data === "string" && typeof i.mimeType === "string") : [];
      return { text: o.text, ...(o.isError === true && { isError: true }), ...(images.length && { images }) };
    }
  } catch { /* below */ }
  return { text: "the tool's result is unreadable", isError: true };
}

// ---- the dashboard's side -------------------------------------------------------

/**
 * Dashboard side: queues tool `name` of the lease's workspace, with the arguments whole, and waits for the row's result.
 * `live` says whether the lease still holds (checked on each poll; a call still queued when it ends is withdrawn, one
 * already running is left to finish in the job), `signal` is the client going away, `tick` is called about every 15 s
 * while a job runs the call. A call no job takes within QUEUED_LIMIT_MS is withdrawn. With the lease's `secret` each poll
 * reads the lease's liveness with the row and calls `live` only when that read does not find the lease held.
 */
export async function relayWorkspaceCall(db: Db, lease: { id: number; runId: number | null }, name: string, args: unknown,
  opts: { live: () => Promise<boolean>; secret?: string; signal?: AbortSignal; tick?: () => void }): Promise<WorkspaceToolResult> {
  const waker = new Waker();
  let id = -1;
  const sub = db.listen(REPLY_CHANNEL, (p) => { if (p === null || p === String(id)) waker.poke(); });
  try {
    const queued = await queueCall(db, lease, name, args);
    if (!queued) return refusal("this call has no live workspace");
    id = queued.id;
    const ws = { id: queued.workspaceId };
    const queuedAt = Date.now();
    let lastTick = Date.now(), listening = false, failingSince: number | null = null;
    for (;;) {
      await waker.wait(Math.min(listening ? SAFETY_POLL_MS : allocation.pollMs, TICK_MS), opts.signal);
      // Read before the row: a result written after the read is then sure to wake the next wait.
      listening = sub?.listening() ?? false;
      let p: Poll;
      try {
        p = await relayPoll(db, ws.id, lease, id, name, args, opts, queuedAt);
      } catch (e) {
        if (isFenced(e)) throw e;
        // A failed read or write (the database busy, a connection reset) is tried again at the next poll: the call runs on in
        // the job, which writes its result to the row. Only reads that keep failing end the wait, with what they said.
        if (failingSince === null) console.error(`workspace call ${id} (${name}): the relay's read failed, waiting on: ${(e as Error)?.stack ?? e}`);
        failingSince ??= Date.now();
        if (opts.signal?.aborted || Date.now() - failingSince >= RELAY_READ_FAILURE_MS) {
          const said = cleanOutput(Buffer.from(String((e as Error)?.message ?? e))).slice(0, 300);
          return { text: `failed: AutoCraft could not read the result of call ${id} (${said}); it may still run in the workspace (for a shell command: shell_status ${id})`, isError: true };
        }
        continue;
      }
      failingSince = null;
      if ("out" in p) return p.out;
      if (opts.tick && p.running && Date.now() - lastTick >= TICK_MS) {
        lastTick = Date.now();
        opts.tick();
      }
    }
  } finally {
    sub?.off();
  }
}

/** One poll of the relay: the call's answer, or whether a job runs it. */
type Poll = { out: WorkspaceToolResult } | { running: boolean };

/** Reads call `id`'s row once and answers it when it has its result, or when the wait for it is over (relayWorkspaceCall). */
async function relayPoll(db: Db, workspaceId: number, lease: { id: number; runId: number | null }, id: number, name: string, args: unknown,
  opts: { live: () => Promise<boolean>; secret?: string; signal?: AbortSignal }, queuedAt: number): Promise<Poll> {
  const r = await db.fresh(() => loadCallPoll(db, id, { now: Date.now(), ...(opts.secret !== undefined && { lease: { secret: opts.secret, callId: lease.id } }) }));
  if ((r?.state === "done" || r?.state === "failed") && r.result) {
    const out = parseResult(r.result);
    // The session gets its images even when the row's bytes could not be dropped; the prune drops them later.
    if (out.images) {
      await (r.kept === null ? settleImages(db, workspaceId, lease.runId, id, r.result) : r.kept >= KEPT_IMAGES ? stubKept(db, id, r.result) : Promise.resolve())
        .catch((e: unknown) => { if (isFenced(e)) throw e; console.error(`workspace call ${id}: its images were not settled: ${(e as Error)?.message ?? e}`); });
    }
    return { out };
  }
  // A claimed call has a deadline from its claim (the waits before its exec) and then from its exec (its time limit and start).
  // Past it the session is told, and the call's own later result no longer replaces that (the settles are compare-and-sets).
  if (r?.state === "running" && r.deadline_at !== null && Date.parse(r.deadline_at) < Date.now()) {
    const out: WorkspaceToolResult = { text: `failed: no result by the call's deadline; it may still run in the workspace (for a shell command: shell_status ${id})`, isError: true };
    if ((await markCalls(db, [{ id, where: ["running"], set: { state: "failed", result: JSON.stringify({ ...out, infra: true, start: "relay" }), finished_at: iso() } }])).size) return { out };
    // It settled meanwhile: the next poll reads its result.
    return { running: false };
  }
  if (r?.state === "queued" && Date.now() - queuedAt >= QUEUED_LIMIT_MS) {
    const why = `no job took the call within ${Math.round(QUEUED_LIMIT_MS / 60_000)} min, so nothing serves the workspace now; the call did not run`;
    // A job that claimed it meanwhile runs it: the wait goes on.
    if ((await markCalls(db, [{ id, where: ["queued"], set: { state: "failed", result: JSON.stringify({ ...refusal(why), infra: true }), finished_at: iso() } }])).size) return { out: refusal(why) };
    return { running: false };
  }
  const gone = opts.signal?.aborted ? "the request was cancelled" : !r ? "the call is gone" : r.live !== 1 && !await opts.live() ? "the lease is gone" : null;
  if (gone) {
    const withdrawn = await markCalls(db, [{ id, where: ["queued"], set: { state: "failed", result: JSON.stringify(refusal(gone)), finished_at: iso() } }]);
    if (withdrawn.size) return { out: refusal(gone) };
    // A foreground command whose caller left (the harness ended the request, or the connection dropped) has nobody to read
    // its result, and its build would hold cargo's locks against the call the session makes next: it is killed. A lease that
    // is over has its commands killed by the job instead (WorkspaceServer: a failed call, or the call's next lease).
    if (opts.signal?.aborted && name === "shell" && (args as { background?: unknown } | null)?.background !== true && await opts.live()) await abandon(db, workspaceId, lease.runId, id);
    return { out: { text: `call ${id} did not finish before ${gone}; it runs on in the workspace (for a shell command: shell_status ${id})`, isError: true } };
  }
  return { running: r?.state === "running" };
}

/** Queues a shell_kill of foreground shell call `id` under the lease's run, which is live, for the job that serves the workspace. */
async function abandon(db: Db, workspaceId: number, runId: number | null, id: number): Promise<void> {
  await addWorkspaceCalls(db, [{
    workspace_id: workspaceId, n: null, run_id: runId, tool: "shell_kill", args: JSON.stringify({ id }), state: "queued", result: null, created_at: iso(), started_at: null, deadline_at: null, finished_at: null,
  }]);
  await db.notify(CALL_CHANNEL, String(workspaceId));
}

/**
 * Once the session has a result's images, the row keeps their bytes while the session has kept fewer than KEPT_IMAGES;
 * past that it keeps only their type, size and hash. The rest of the result stays as the record.
 */
export async function settleImages(db: Db, workspaceId: number, runId: number | null, id: number, stored: string): Promise<void> {
  if (await countKeptImages(db, workspaceId, runId, id) < KEPT_IMAGES) return;
  await stubKept(db, id, stored);
}

/** Keeps only the type, size and hash of the images of row `id`, which still holds `stored` (a compare-and-set). */
async function stubKept(db: Db, id: number, stored: string): Promise<void> {
  const stubbed = stubbedImages(stored, "session image limit");
  if (stubbed !== null) await stubRows(db, [{ id, stored, stubbed }]);
}

/** Drops the image bytes of calls in workspaces that ended more than IMAGE_KEEP_MS ago. Returns the rows changed. */
export async function pruneWorkspaceImages(db: Db, nowMs: number = Date.now()): Promise<number> {
  let n = 0, last = 0;
  for (;;) {
    const r = await pruneWorkspaceImageBatch(db, nowMs, last);
    if (!r.rows) return n;
    n += r.rows;
    last = r.last;
  }
}

// ---- the job's side -------------------------------------------------------------

const sessions = new WeakMap<Db, Map<number, ToolSession>>();

/**
 * The job process's session on a workspace, kept for the process's life so its limits and queue span every turn. A
 * runner outside the cluster cannot exec in the pod and refuses every call.
 */
export function jobSession(db: Db, workspaceId: number): ToolSession {
  let m = sessions.get(db);
  if (!m) sessions.set(db, m = new Map());
  let s = m.get(workspaceId);
  if (!s) {
    const api = inClusterApi();
    // A job inherits its runner's fence (AUTOCRAFT_FENCE): once another copy leads, its commands no longer reach the pod.
    s = api ? new WorkspaceSession(db, guardedApi(api, () => assertFence(db)), workspaceId) : { call: async () => refusal("this runner is not in the cluster, so it cannot reach the workspace") };
    m.set(workspaceId, s);
  }
  return s;
}

const parseArgs = (text: string): unknown => {
  try { return JSON.parse(text); } catch { return null; }
};

/**
 * Runs claimed tool calls of one workspace on its session, side by side, and settles their rows: the part a job's
 * WorkspaceServer and a workspace tool host (src/build/workspace-host.ts) share. A model call's later lease (the earlier one
 * ended without its reply: stopped, lost or given back) has the earlier run's shells killed before its calls start.
 */
export class WorkspaceRows {
  readonly db: Db;
  readonly workspaceId: number;
  readonly session: ToolSession;
  /** The holder its re-attached rows record (src/build/holder.ts). */
  readonly holder: string;
  /** Rows this process handed to the session and that have not settled. */
  readonly #running = new Set<number>();
  /** The model run (lease) whose calls ran last, by model call. */
  readonly #runs = new Map<number, number>();
  /** The kill of earlier runs' shells, which later runs' calls wait for. */
  #stopping: Promise<void> | null = null;

  constructor(db: Db, workspaceId: number, session: ToolSession, holder: string = holderId()) {
    this.db = db;
    this.workspaceId = workspaceId;
    this.session = session;
    this.holder = holder;
  }

  /** Calls still running on the session. */
  get running(): number {
    return this.#running.size;
  }

  /**
   * Takes over rows an earlier process left running: a shell command the session started is handed back to it, which
   * re-attaches instead of running it again; any other such call is failed, since its outcome is unknown and its stored
   * arguments are cut. The workspace's seed fetch it left running is fetched again on its row (WorkspaceSession.adoptSeedFetch).
   * The caller passes only rows whose holder has exited (src/build/holder.ts mayTakeOver); a re-attached row is held by this process.
   * A row handed back gets WAIT_LIMIT.ms more past its deadline (or now), for the session's status calls and kill, so the relay
   * does not fail a call that is still being followed.
   */
  async takeOver(left: readonly WorkspaceCallRow[]): Promise<void> {
    for (const r of left) {
      if (this.#running.has(r.id)) continue;
      const deadline = new Date(Math.max(r.deadline_at ? Date.parse(r.deadline_at) || 0 : 0, Date.now()) + WAIT_LIMIT.ms).toISOString();
      if (r.n !== null && (await markCalls(this.db, [{ id: r.id, where: ["running"], set: { held_by: this.holder, deadline_at: deadline } }])).has(r.id)) this.#run(r.id, r.tool, parseArgs(r.args));
      else if (r.n !== null) continue;
      else if (await this.#settle(r.id, "failed", { text: "failed: the runner restarted while this call ran, so its outcome is unknown; check the workspace and call it again", isError: true })) await this.db.notify(REPLY_CHANNEL, String(r.id));
    }
    // The seed's dependency fetch an earlier process left running is fetched again before any call waits for it. When that
    // cannot be read, a call waits for the row only until its deadline (seedFetchWait).
    await this.session.adoptSeedFetch?.().catch(() => {});
  }

  /**
   * Claims with `claim` (in one transaction: a call claimed by a pass that then fails would stay running with nothing that runs
   * it) and starts the rows; `callOf` names the model call of a run. `siblingOf` says whether a model call is a read-only
   * sibling's, whose tool calls do not wait for the seed's fetch (WorkspaceSession.call); a check that throws counts as not a
   * sibling, since every claimed row must be started. The claim writes `deadlineAt` on the
   * rows it claims: the call's wait limit (WAIT_LIMIT) and CALL_GRACE_MS, which the session moves on once the call's exec starts.
   * Each row waits for the kill of an earlier run's shells within its own wait limit, so nothing here waits for an exec.
   */
  async serve(claim: (deadlineAt: string) => Promise<ClaimedCall[]>, callOf: (runId: number) => number | undefined, siblingOf?: (callId: number) => boolean | Promise<boolean>): Promise<void> {
    const { db } = this;
    const waitUntil = Date.now() + WAIT_LIMIT.ms;
    const deadlineAt = new Date(waitUntil + CALL_GRACE_MS).toISOString();
    // Row writes only (the claim's compare-and-set and the rows' arguments): serving a tool call never waits for the writer lock.
    // Pipelined, the claim goes out with the transaction's BEGIN.
    const parsed = await retryRows(db, () => db.write(async () => {
      const rows = (await claim(deadlineAt)).filter((r) => !this.#running.has(r.id));
      // The session gets the whole arguments; the row keeps them cut to its record size.
      const parsed = rows.map((r) => ({ ...r, parsed: parseArgs(r.args), stored: JSON.stringify(capJson(parseArgs(r.args) ?? {})) }));
      const cut = parsed.filter((r) => r.stored !== r.args);
      if (cut.length) await markCalls(db, cut.map((r) => ({ id: r.id, set: { args: r.stored } })));
      return parsed;
    }, { rows: true, pipeline: true }));
    // The kills exec in the pod, so they run after the claim's transaction.
    for (const runId of new Set(parsed.flatMap((r) => (r.runId === null ? [] : [r.runId])))) {
      const call = callOf(runId);
      if (call === undefined) continue;
      const old = this.#runs.get(call);
      if (old === runId) continue;
      this.#runs.set(call, runId);
      if (old !== undefined) this.#stopInBackground(old);
    }
    const before = this.#stopping ?? undefined;
    for (const r of parsed) {
      const call = r.runId === null ? undefined : callOf(r.runId);
      let sibling = false;
      try {
        sibling = call !== undefined && siblingOf !== undefined && await siblingOf(call);
      } catch {
        // A claimed row must start: one whose check failed runs as the workspace's own call's, waiting for the seed's fetch.
      }
      const claimed = r.startedAt === undefined ? undefined : { runId: r.runId, startedAt: r.startedAt, workspaceState: r.workspaceState ?? null };
      this.#run(r.id, r.tool, r.parsed, { waitUntil, before, sibling, ...(claimed && { claimed }) });
    }
  }

  /** Starts the kill of run `runId`'s shells (#stopRun) without waiting for it; the calls started after it wait for it (#stopping). */
  #stopInBackground(runId: number): void {
    const kill = this.#stopRun(runId).catch(() => { /* the pod's own limits end them */ });
    const all: Promise<void> = this.#stopping ? Promise.all([this.#stopping, kill]).then(() => {}) : kill;
    this.#stopping = all;
    void all.finally(() => { if (this.#stopping === all) this.#stopping = null; });
  }

  /**
   * Model call `callId` has ended: refuses the calls of its last lease that nobody will run. Refusing needs no live lease,
   * since nothing runs. Calls running on the session finish and settle their rows. A call that failed (stopped at its limits,
   * its lease lost for good, withdrawn) has the shell commands of its last run killed: no session reads them, and their builds
   * would hold cargo's locks against the next run. A call still queued or leased (a job restart) keeps them. With `background`
   * (a workspace tool host's pass, which must not wait for an exec) the kill is started and not waited for; calls served after it
   * still wait for it, within their wait limit.
   */
  async endCall(callId: number, o: { background?: boolean } = {}): Promise<void> {
    const { db } = this;
    this.#runs.delete(callId);
    const refused = await refuseQueuedCalls(db, this.workspaceId, callId, JSON.stringify(refusal("the model call is over")));
    for (const id of refused) await db.notify(REPLY_CHANNEL, String(id));
    const failed = await loadFailedRunOf(db, callId);
    if (failed === null) return;
    if (o.background) this.#stopInBackground(failed);
    else await this.#stopRun(failed);
  }

  /**
   * Runs one claimed row on the session and wakes the dashboard. A row the session left unsettled gets the result it returned.
   * `before`: the kill of an earlier run's shells, waited for until `waitUntil` (the call's wait limit, which the session's own
   * waits share); past it the call is not run.
   */
  #run(id: number, tool: string, args: unknown, o: { waitUntil?: number; before?: Promise<void>; sibling?: boolean; claimed?: ClaimedRow } = {}): void {
    this.#running.add(id);
    const waitUntil = o.waitUntil ?? Date.now() + WAIT_LIMIT.ms;
    let state: "done" | "failed" = "done";
    // Whether the session settled the row and woke its waiter in one write (ToolSession.settlesRows).
    let settled = false;
    void (async (): Promise<WorkspaceToolResult> => {
      if (o.before && !await settlesBy(o.before, waitUntil)) {
        state = "failed";
        return { text: `not run: the shell commands of the model call's earlier run are still being stopped (it waited ${Math.round(WAIT_LIMIT.ms / 1000)} s); call it again`, isError: true };
      }
      const out = await this.session.call(tool, args, id, { waitUntil, ...(o.sibling && { sibling: true }), ...(o.claimed && { claimed: o.claimed }), wake: REPLY_CHANNEL });
      settled = this.session.settlesRows === true;
      return out;
    })()
      // The settle wakes the dashboard's wait on the row, whether or not the session settled the row itself.
      .then(async (res) => { if (!settled) await this.#settle(id, state, res, REPLY_CHANNEL); }, async (e: unknown) => {
        await this.#settle(id, "failed", { text: `failed: ${String((e as Error)?.message ?? e).slice(0, 200)}`, isError: true, ...(isWorkspaceInfra(e) && { infra: true as const }) }, REPLY_CHANNEL);
      })
      .catch(() => { /* the database is closed: the process is ending */ })
      .finally(() => this.#running.delete(id));
  }

  /** Settles a row that is still queued or running; true when it did. With `wake`, wakes the dashboard's wait on it in the same write. */
  async #settle(id: number, state: "done" | "failed", res: WorkspaceToolResult & { infra?: true }, wake?: string): Promise<boolean> {
    const set = { state, result: JSON.stringify(res), finished_at: iso() };
    return wake ? await settleToolCall(this.db, id, ["queued", "running"], set, wake) : (await markCalls(this.db, [{ id, where: ["queued", "running"], set }])).has(id);
  }

  /** Kills the shell commands the run started that still run (WorkspaceSession.stopShells). */
  async #stopRun(runId: number): Promise<void> {
    if (!this.session.stopShells) return;
    const rows = await loadRunShells(this.db, this.workspaceId, runId);
    if (rows.length) await this.session.stopShells(rows);
  }
}

/** Whether `p` settles before epoch ms `until`. */
async function settlesBy(p: Promise<unknown>, until: number): Promise<boolean> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([p.then(() => true, () => true), new Promise<boolean>((r) => { timer = setTimeout(() => r(false), Math.max(0, until - Date.now())); })]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Job side: serves the workspace bound to one remote call while the job waits for that call (setting workspace_tool_host
 * `job`). `serve` claims the queued calls that came under the call's live lease and runs them side by side on the session
 * (which queues beyond its own limit and settles each row); a call from an earlier lease is left for its dashboard request to
 * withdraw. `end` answers what is still queued. While a workspace tool host holds the workspace's serve lease, the host
 * serves its calls and this server claims and takes over nothing.
 */
export class WorkspaceServer {
  readonly db: Db;
  readonly callId: number;
  readonly workspaceId: number;
  readonly session: ToolSession;
  /** The call is a read-only sibling's, whose tool calls do not wait for the seed's fetch (WorkspaceSession.call). */
  readonly sibling: boolean;
  readonly #rows: WorkspaceRows;
  #sub: Subscription | null = null;
  /** The serve under way (serve), and whether another was asked for while it ran. */
  #serving: Promise<void> | null = null;
  #again = false;
  /** Called when a serve on a tool call's wake failed: the caller's next read of the call serves it (src/remote/calls.ts awaitCall). */
  onMissed: (() => void) | null = null;

  private constructor(db: Db, callId: number, workspaceId: number, session: ToolSession, sibling: boolean) {
    this.db = db;
    this.callId = callId;
    this.workspaceId = workspaceId;
    this.session = session;
    this.sibling = sibling;
    this.#rows = new WorkspaceRows(db, workspaceId, session);
  }

  /**
   * The server of the workspace bound to `callId`, listening for its calls; null when no live workspace is bound to it.
   * First it takes over the rows of the lease that an earlier process of the job left running (a runner restart;
   * WorkspaceRows.takeOver).
   */
  static async open(db: Db, callId: number, sessionOf: (db: Db, workspaceId: number) => ToolSession = jobSession): Promise<WorkspaceServer | null> {
    const ws = await loadBoundWorkspace(db, callId);
    if (!ws) return null;
    const s = new WorkspaceServer(db, callId, ws.id, sessionOf(db, ws.id), ws.sibling);
    await s.#rows.takeOver((await loadRunningCalls(db, ws.id, callId)).filter((r) => mayTakeOver(r.held_by)));
    // Served once its LISTEN is in effect too: a call queued before then sent its wake to nobody.
    s.#sub = db.listen(CALL_CHANNEL, (p) => { if (p === null || p === String(ws.id)) void s.serve().catch(() => s.onMissed?.()); },
      { onListening: (on) => { if (on) void s.serve().catch(() => s.onMissed?.()); } });
    // The channel may be listened on in this process already (another server, the runner's own listening): its LISTEN is in
    // effect and no listening change follows, but a call queued before this subscription sent its wake before the handler existed.
    if (s.#sub?.listening()) void s.serve().catch(() => s.onMissed?.());
    return s;
  }

  /** Calls still running on the session. */
  get running(): number {
    return this.#rows.running;
  }

  /** Whether the workspace's tool calls reach this server by their wake now (CALL_CHANNEL); while false its caller polls for them. */
  listening(): boolean {
    return this.#sub?.listening() ?? false;
  }

  /**
   * Claims and starts the queued calls. One serve runs at a time: one asked for meanwhile runs once more after it (a call queued
   * after its claim), and every caller waits for that.
   */
  async serve(): Promise<void> {
    if (this.#serving) {
      this.#again = true;
      return await this.#serving;
    }
    this.#serving = (async () => {
      try {
        do {
          this.#again = false;
          await this.#serveOnce();
        } while (this.#again);
      } finally {
        this.#serving = null;
      }
    })();
    return await this.#serving;
  }

  async #serveOnce(): Promise<void> {
    await this.#rows.serve(async (deadlineAt) => {
      const c = await claimToolCalls(this.db, this.workspaceId, this.callId, holderId(), deadlineAt);
      return c.rows.map((r) => ({ ...r, workspaceState: c.workspaceState }));
    }, () => this.callId, () => this.sibling);
  }

  /** The call has ended: stops listening and answers what is still queued (WorkspaceRows.endCall). */
  async end(): Promise<void> {
    try {
      this.#sub?.off();
    } finally {
      this.#sub = null;
    }
    await this.#rows.endCall(this.callId);
  }
}
