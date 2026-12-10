// The `work` MCP server's tools. A session's tool call is a queued workspace_calls row; the job that owns the
// workspace runs it here, in the pod through `ws`, and writes the result to the row. The dashboard only relays
// (src/build/workspace-relay.ts).
//
// Everything the session sends goes into fixed argv data positions of a `ws` subcommand or onto stdin; only the shell
// tool's own command runs as `bash -c`, so a login profile never resets the image's PATH, in the pod. Output from the pod is decoded with replacement and stripped of
// control characters; images are only checked for their signature and size, never decoded.
import { createHash } from "node:crypto";
import type { Db } from "../db/index.ts";
import { addWorkspaceCalls, loadCallAccounting, loadToolCalls, loadWorkspaces, markCalls, writeToolCall } from "../data/build/index.ts";
import type { WorkspaceCallRow } from "../data/build/index.ts";
import { loadRunAllowedTools } from "../data/runners/index.ts";
import type { ExecOptions, KubeApi } from "./kube-api.ts";
import {
  ArgError, checkArgs, cutMiddle, FILE_MAX_BYTES, GLOB_LIMIT, IMAGE_EDGE, IMAGE_MAX_BYTES, imageMime, imageSize, isToolName, OUTPUT_CAP, podPath,
  READ_LINE_CHARS, seconds, SESSION_IMAGES, SRC_ROOT, TOOL_DEFINITIONS, WORK_ROOT, type Args, type Rect, type WorkspaceToolName,
} from "./workspace-tool-specs.ts";
import { adoptSeedFetches, DEPENDENCIES_CALL_MS, fetchDependencies, latestSeedFetch, NEEDS_DEPENDENCIES, NO_MIRROR_NOTE, seedFetchWait, STILL_FETCHING } from "./workspace-fetch.ts";
import { READY_FALLBACK_MS, READY_LIMIT_MS } from "./workspace-launch.ts";
import { WakeWatch, wakeKey, wakeListening } from "../data/jobs/index.ts";
import { isHeavyCommand, workspaceCpu, workspaceCpuIo } from "./workspace-cpu.ts";
import { BUILD_CONTAINER } from "./workspace-pods.ts";
import { awaitBuildStart, buildCallWait, buildEnd, buildPodOf, buildPodsOn, buildTreeChange, keepMoving, markKilled, NO_OUTPUT, resumeMoved, runsInBuildPod, startBuildPod, stopBuildCall, workspaceHelperBuilds, type BuildCommand } from "./workspace-build.ts";
import { remakeWait } from "./workspace-move.ts";
import { releaseAgentBuildSlot } from "./agent-build-slots.ts";
import type { InfraLayer } from "../task/contract.ts";
import { CALL_GRACE_MS, cleanOutput, EXEC_START, ExecStartError, isWorkspaceInfra, resumeWorkspace, startedHelper, takeCallNumber, type StartedRaw, type WsHeader, type WsRaw } from "./workspaces.ts";

/** The MCP server of a workspace session's tools. Claude Code reserves the name `workspace` and drops a server so named. */
export const WORKSPACE_SERVER = "work";

/** One image of a tool result: base64 PNG, JPEG, GIF or WebP, already scaled in the pod. */
export type ToolImage = { data: string; mimeType: "image/png" | "image/jpeg" | "image/gif" | "image/webp" };
/** A workspace tool's result. `images` follow the text in the MCP reply's content. */
export type WorkspaceToolResult = { text: string; isError?: boolean; images?: ToolImage[] };

/** The MCP tool definitions (name, description, inputSchema, annotations) of the workspace server. */
export const WORKSPACE_TOOLS: readonly unknown[] = TOOL_DEFINITIONS;

/**
 * Per-session limits, counted from the workspace's call rows so a job restart keeps them. Calls, shell time, images, exec slots
 * and running background commands are each model run's own (the rows' run_id): a run that goes on in a stopped run's
 * workspace starts with its whole budget, and a review's specialist passes, which share one workspace, each have theirs.
 */
export const SESSION_LIMITS = { calls: 2000, shellMs: 3 * 3600_000, execs: 4, background: 4 } as const;
/**
 * What all the runs in one workspace hold at once: exec slots and running background commands. A review's passes (up to
 * PASSES_MAX of a large change, most of them reading files) share them; builds wait on cargo's lock in the pod anyway.
 */
export const WORKSPACE_LIMITS = { execs: 16, background: 16 } as const;

/**
 * How long a call may wait before its exec starts: for the workspace to be ready (a resume), for the seed's dependency fetch, for
 * the path's lock and the exec slots, and for the kill of an earlier run's shells (WorkspaceRows). Past it the call is not run and
 * the model is told why, so a call never waits longer than the session's harness counts it as progress. An object so tests can lower it.
 */
export const WAIT_LIMIT = { ms: 120_000 };

/** The job's own deadline for an exec, past the pod's `timeout`: then it closes the stream and kills the command. */
const JOB_GRACE_MS = 15_000;
const SMALL_OUT = 64 * 1024;
const RUN_OUT = 256 * 1024;
/** Bytes of lines `ws read` returns at most (READ_CAP in the helper). */
const READ_BYTES = 128 * 1024;

/** The call that clones a workspace's upstream repositories (src/task/upstreams.ts). */
export const UPSTREAM_CLONE_TOOL = "upstream-clone";
/**
 * The launcher's, the operator's and a job's own calls (execWs), and an agent workspace's patch setup, diff and build
 * (src/build/agent-workspaces.ts); every other row is a session tool call that counts.
 */
export const OWN_CALLS = ["seed", UPSTREAM_CLONE_TOOL, "checkpoint", "cli", "report", "agent-setup", "agent-diff", "agent-build"];
/** A killed command's process group gets this long after SIGTERM. */
const KILL_GRACE_MS = 5_000;
/** app_start's exec: the helper waits 30 s for the window, after up to 15 s for a display that had to start again. */
const APP_START_MS = 75_000;
const APP_STOP_MS = 30_000;
const SHOT_MS = 60_000;
const appLog = (n: number) => `${WORK_ROOT}/.ws/apps/${n}.log`;
/** How often a call waiting for its workspace to come back reads the row. */
const READY_POLL_MS = 3000;
/** How long a foreground command in a build pod waits for its status at a time, between reads of the pod. */
const BUILD_STATUS_WAIT_SEC = 60;
/** How long a build pod's running container may take to start the call before its status shows it. */
const BUILD_CALL_START_MS = 60_000;
/** How often a waiting command's row records its wait and moves its deadline. */
const WAIT_NOTE_MS = 30_000;
/**
 * The longest a foreground command waits for its build pod before it goes on in the background (at most its own limit): well
 * inside the Task Runner's progress cover of an open tool call (its limit plus 5 minutes, worker/autocraft.mjs TOOL_GRACE_MS).
 */
const BUILD_FOREGROUND_WAIT_MS = 5 * 60_000;

/** Bookkeeping a call row's result carries, read back when a session is rebuilt. Numbers only, so SQL can read them. */
/** `later`: the command's build pod is made later (Later on the row). */
type Acct = { ms?: number; bytes?: number; bg?: 1; limit?: number; ref?: number; ended?: 0 | 1; images?: number; later?: 1 };
/**
 * A command handed back to the session while the job goes on making its build pod (quota, an agent build slot): what makes the
 * pod again when a restarted job lost that wait (the row's args cut long strings). Stored on its row, never shown to the session;
 * `stdin`: the command has stdin, which the first look wrote to the volume. `pod`, `baseCommit`, `restoredAt`: the tree it was
 * queued for (workspace-build.ts BuildTree), so a job that makes the pod again after a restart does not run it on another tree;
 * a row stored before they were kept has none of them.
 */
type Later = { cwd: string; command: string; limitSec: number; stdin?: true; pod?: string; baseCommit?: string | null; restoredAt?: string | null; notRun?: string };
/**
 * `infra`: AutoCraft's infrastructure failed the call, not the session's work; `layer`: which layer, when the tool knows it;
 * `start`: the call hit a start deadline, of its exec into the pod (`exec`) or of the relay waiting for its result (`relay`);
 * `later`: stored on the row (Later).
 */
type Out = WorkspaceToolResult & { acct?: Acct; infra?: true; layer?: InfraLayer; start?: "exec" | "relay"; later?: Later };
/**
 * A shell command whose time still counts: running ones, and background ones. Times are the job's: the pod's call files
 * are writable by the session, so what they say about a command is advisory (the pod's own limits are the hard bounds).
 * `n` is 0 until the call number is taken. `run`: the model run whose budget it uses. `killMs`: when the job killed it.
 * `heavy`: it raised the workspace's CPU request (workspace-cpu.ts) and has not been seen ending. `build`: it runs in a build pod
 * of its own (workspace-build.ts); unknown for a command a restarted job found running. `slot`: its build pod holds a slot of the
 * agent build share (agent-build-slots.ts), which goes back when the job sees the command end. `later`: its row holds a Later.
 */
type Cmd = { n: number; run: number | null; startMs: number; limitMs: number; endMs: number | null; background: boolean; killMs?: number; heavy?: boolean; build?: boolean; slot?: boolean; later?: boolean };
/** One model run's budget: its call rows that count, its finished foreground shell time, its images. */
type Budget = { counted: Set<number>; fgMs: number; images: number };

class Refused extends Error {}
/** A call that was not run because a wait before its exec passed the call's wait limit (WAIT_LIMIT); the message says which. */
class NotRun extends Error {}

/** `p`, or a NotRun with `why()` once `signal` fires; `p`'s own failure after that is dropped. */
async function unlessAborted<T>(p: Promise<T>, signal: AbortSignal | undefined, why: () => string): Promise<T> {
  if (!signal) return await p;
  void p.catch(() => { /* answered by the race */ });
  let onAbort: (() => void) | undefined;
  try {
    return await Promise.race([p, new Promise<never>((_, reject) => {
      onAbort = () => reject(new NotRun(why()));
      if (signal.aborted) onAbort();
      else signal.addEventListener("abort", onAbort, { once: true });
    })]);
  } finally {
    if (onAbort) signal.removeEventListener("abort", onAbort);
  }
}

const statusLine = (h: Extract<WsHeader, { kind: "status" }>): string =>
  h.state === "running" ? `running for ${seconds(h.ms)}` : h.state === "exited" ? `exited ${h.exit} after ${seconds(h.ms)}` : h.state === "timed-out" ? `timed out after ${seconds(h.ms)}` : `killed after ${seconds(h.ms)}`;

/** The text of a helper call that did not give the header the caller expected. */
const helperFailure = (r: WsRaw, what: string): Out => ({
  text: r.header?.kind === "error" ? `failed: ${what}: ${r.header.message || r.header.code}` : `failed: ${what}: ${r.error ?? "the workspace helper gave no answer"}${r.stderr ? `\n${r.stderr}` : ""}`,
  isError: true,
});

/**
 * Runs at most `max` tasks at once, the rest in arrival order. A task waiting for a slot leaves the queue when its `signal`
 * fires, with a NotRun that names the slots (`what`).
 */
class Gate {
  private active = 0;
  private readonly waiting: (() => void)[] = [];
  private readonly max: number;
  private readonly what: string;
  constructor(max: number, what: string) {
    this.max = max;
    this.what = what;
  }
  private async take(signal?: AbortSignal): Promise<void> {
    if (this.active < this.max) {
      this.active++;
      return;
    }
    await new Promise<void>((resolve, reject) => {
      const onAbort = (): void => {
        const i = this.waiting.indexOf(enter);
        if (i < 0) return;
        this.waiting.splice(i, 1);
        reject(new NotRun(`${this.what} are all held by other calls`));
      };
      // Handed the slot of a task that ended (release): the slot passes on without being counted free.
      const enter = (): void => {
        signal?.removeEventListener("abort", onAbort);
        resolve();
      };
      this.waiting.push(enter);
      if (signal?.aborted) onAbort();
      else signal?.addEventListener("abort", onAbort, { once: true });
    });
  }
  private release(): void {
    const next = this.waiting.shift();
    if (next) next();
    else this.active--;
  }
  async run<T>(f: () => Promise<T>, signal?: AbortSignal): Promise<T> {
    await this.take(signal);
    try {
      return await f();
    } finally {
      this.release();
    }
  }
  /** Runs `f` holding every slot: after the tasks running now, before the ones that arrive later. */
  async runAll<T>(f: () => Promise<T>, signal?: AbortSignal): Promise<T> {
    let held = 0;
    try {
      for (; held < this.max; held++) await this.take(signal);
      return await f();
    } finally {
      for (; held > 0; held--) this.release();
    }
  }
}

/**
 * One session's tools on one workspace: argument checks, per-session limits, concurrency and the exec into the pod.
 * The owning job keeps one instance per workspace for the session's life. `call` settles the row itself: state
 * done (failed when the exec could not run) and `result` = the WorkspaceToolResult as JSON, plus `acct` bookkeeping; with
 * `wake`, the same write wakes the dashboard's wait on the row (`settlesRows`).
 */
export class WorkspaceSession {
  /** `call` settles its row and, given `wake`, wakes the row's waiter in the same write, unless it throws. */
  readonly settlesRows = true;
  readonly db: Db;
  readonly api: KubeApi;
  readonly workspaceId: number;
  private loaded: Promise<void> | null = null;
  /** Each model run's budget, by run id (null: calls of no run). */
  private readonly budgets = new Map<number | null, Budget>();
  /** The run of each call row the session has seen. */
  private readonly runs = new Map<number, number | null>();
  private readonly cmds = new Map<number, Cmd>();
  /** Log bytes of each shell call the session has seen, so shell_status returns only what is new. */
  private readonly seen = new Map<number, number>();
  private readonly gate = new Gate(WORKSPACE_LIMITS.execs, "the workspace's exec slots");
  /** Each model run's exec slots, inside the workspace's. */
  private readonly runGates = new Map<number | null, Gate>();
  private readonly pathLocks = new Map<string, Promise<void>>();
  /** The wait for the workspace to be ready that the session's calls share. */
  private ready: Promise<void> | null = null;
  /** The workspace's state as that wait last read it. */
  private readyState: string | null = null;
  /** When each row started, so the row's settling keeps the first time. */
  private readonly startedAt = new Map<number, string | null>();
  /** The model runs whose first call that needs the dependencies has been made: the missing-crates note goes to that call only. */
  private readonly depsChecked = new Set<number | null>();
  /** Rows as their claim left them (running, no call number yet), until the session starts or settles them: no read finds more. */
  private readonly claimed = new Set<number>();

  constructor(db: Db, api: KubeApi, workspaceId: number) {
    this.db = db;
    this.api = api;
    this.workspaceId = workspaceId;
  }

  /**
   * Runs tool `name` with `args` for the queued workspace_calls row `row` and returns its result; never throws for a tool error.
   * `waitUntil` (epoch ms, default WAIT_LIMIT.ms from now) ends the waits before the call's exec starts: past it the call is not run.
   * `sibling`: the row is a read-only sibling call's (a review's specialist pass), which does not wait for the seed's fetch.
   * `claimed`: the row was just claimed for this call (its run, its start, the workspace's state then), so it is not read again.
   * `wake`: the channel the settle wakes the row's waiter on.
   */
  async call(name: string, args: unknown, row: number, o: { waitUntil?: number; sibling?: boolean; claimed?: ClaimedRow; wake?: string } = {}): Promise<WorkspaceToolResult> {
    await (this.loaded ??= this.load().catch((e: unknown) => {
      this.loaded = null;
      throw e;
    }));
    // A row that already has its result (a job restarted after settling it) is answered from it, never run again.
    const prior = o.claimed ? { state: "running", started_at: o.claimed.startedAt, run_id: o.claimed.runId, result: null } : await this.rowOf(row);
    if (o.claimed) this.claimed.add(row);
    this.startedAt.set(row, prior?.started_at ?? null);
    const stored = prior && (prior.state === "done" || prior.state === "failed") ? storedResult(prior.result) : null;
    if (stored) {
      if (o.wake) await this.db.notify(o.wake, String(row));
      return stored;
    }
    this.runs.set(row, prior?.run_id ?? null);
    const { counted } = this.budget(row);
    let out: Out;
    let state: "done" | "failed" = "done";
    if (!counted.has(row) && counted.size >= SESSION_LIMITS.calls) {
      out = { text: `refused: the session's ${SESSION_LIMITS.calls} workspace tool calls are used up; submit your work`, isError: true };
    } else {
      counted.add(row);
      // The waits before the exec end at the call's wait limit; the exec itself has its own limits.
      const waits = new AbortController();
      const timer = setTimeout(() => waits.abort(), Math.max(0, (o.waitUntil ?? Date.now() + WAIT_LIMIT.ms) - Date.now()));
      try {
        if (!isToolName(name)) throw new Refused(`there is no workspace tool ${JSON.stringify(name.slice(0, 64))}`);
        const checked = checkArgs(name, args);
        // The shared wait goes on for the calls after this one. A workspace the claim found ready needs none.
        if (o.claimed?.workspaceState === "ready") this.readyState = "ready";
        else await unlessAborted(this.whenReady(), waits.signal, () => `the workspace is coming back${this.readyState ? ` (${this.readyState})` : ""}`);
        // A tool that needs the dependencies waits for the seed's fetch, which runs beside the model call; a sibling's is told
        // at once that the fetch still runs, so a review's passes never sit on it.
        const held = NEEDS_DEPENDENCIES.has(name) ? await seedFetchWait(this.db, this.workspaceId, { noWait: o.sibling === true, signal: waits.signal }) : null;
        // The wait ran out: settled like the other waits (a failed row, the wait named, the wait time said).
        if (held === STILL_FETCHING) throw new NotRun("the workspace's dependencies are still being fetched");
        out = held !== null ? { text: held, isError: true } : await this.run(name, checked, row, waits.signal);
        if (held === null && NEEDS_DEPENDENCIES.has(name) && checked.background !== true) out = await this.withCrateNote(out, row);
      } catch (e) {
        if (e instanceof Refused || e instanceof ArgError) out = { text: `refused: ${e.message}`, isError: true };
        else if (e instanceof NotRun) {
          state = "failed";
          out = { text: `not run: ${e.message} (it waited ${seconds(WAIT_LIMIT.ms)}); call it again`, isError: true };
        } else {
          state = "failed";
          out = {
            text: `failed: ${cleanOutput(Buffer.from(String(e instanceof Error ? e.message : e))).slice(0, 2000)}`, isError: true, ...(isWorkspaceInfra(e) && { infra: true as const }),
            // The exec into the pod did not start in either try: the cluster's exec failed, not the workspace.
            ...(e instanceof ExecStartError && { layer: "cluster" as const, start: "exec" as const }),
          };
        }
      } finally {
        clearTimeout(timer);
      }
    }
    const { acct, infra, layer, start, later, ...result } = out;
    const at = new Date().toISOString();
    // Only a row still open: one the relay already answered (its deadline passed) keeps what the session was told.
    this.claimed.delete(row);
    await writeToolCall(this.db, this.workspaceId, row, ["queued", "running"],
      { state, result: JSON.stringify({ ...result, ...(acct ? { acct } : {}), ...(infra && { infra, ...(layer && { layer }) }), ...(start && { start }), ...(later && { later }) }), started_at: this.startedAt.get(row) ?? at, finished_at: at },
      { touch: at, touchWhen: "always", ...(o.wake && { wake: o.wake }) });
    this.startedAt.delete(row);
    return result;
  }

  /**
   * `out` with NO_MIRROR_NOTE added when it is the run's first call that needs the dependencies and the workspace's tree has no
   * crates to build with (the launcher found no crate mirror to fetch them through), so a cargo command failing offline is explained.
   */
  private async withCrateNote(out: Out, row: number): Promise<Out> {
    const run = this.runs.get(row) ?? null;
    if (this.depsChecked.has(run)) return out;
    this.depsChecked.add(run);
    return (await latestSeedFetch(this.db, this.workspaceId))?.noMirror ? { ...out, text: `${out.text}\n\n${NO_MIRROR_NOTE}` } : out;
  }

  /** Takes over the seed fetch of the workspace that a process that ended left running (adoptSeedFetches). */
  async adoptSeedFetch(): Promise<void> {
    await adoptSeedFetches(this.db, this.api, this.workspaceId);
  }

  /** Returns once the workspace is ready, resuming a parked one; throws when it cannot come back. Calls that wait at once share one wait. */
  async whenReady(): Promise<void> {
    await (this.ready ??= this.untilReady().finally(() => { this.ready = null; }));
  }

  /** The budget of the run of call row `row`. */
  private budget(row: number): Budget {
    return this.budgetOf(this.runs.get(row) ?? null);
  }

  private budgetOf(run: number | null): Budget {
    let b = this.budgets.get(run);
    if (!b) this.budgets.set(run, b = { counted: new Set(), fgMs: 0, images: 0 });
    return b;
  }

  /** Call counts, shell time and background commands from the workspace's rows. */
  private async load(): Promise<void> {
    const db = this.db;
    const rows = await loadCallAccounting(db, this.workspaceId, OWN_CALLS);
    // Background commands a restart caught mid-launch: their limit was the time their run had left when they started.
    const launching: Cmd[] = [];
    for (const r of rows) {
      const id = Number(r.id);
      this.runs.set(id, r.run_id);
      const b = this.budgetOf(r.run_id);
      if (r.state !== "queued") b.counted.add(id);
      b.images += Number(r.images ?? 0);
      const startMs = r.started_at ? Date.parse(r.started_at) : Date.now();
      if (r.tool === "shell" && r.n !== null) {
        const cmd = { n: Number(r.n), run: r.run_id, startMs, endMs: null };
        if (r.bg) this.cmds.set(id, { ...cmd, limitMs: Number(r.lim ?? 0) * 1000, background: true, ...(r.later && { later: true, build: true }) });
        else if (r.state === "running" && Number(r.background) === 1) {
          const c: Cmd = { ...cmd, limitMs: 0, background: true };
          this.cmds.set(id, c);
          launching.push(c);
        } else if (r.state === "running") this.cmds.set(id, { ...cmd, limitMs: Number(r.timeout ?? 120) * 1000, background: false });
        else if (r.ms !== null) {
          b.fgMs += Number(r.ms);
          this.seen.set(id, Number(r.bytes ?? 0));
        }
      } else if ((r.tool === "shell_status" || r.tool === "shell_kill") && r.ref !== null) {
        const ref = Number(r.ref);
        const c = this.cmds.get(ref);
        if (c && Number(r.ended) === 1 && r.ms !== null) c.endMs = Number(r.ms);
        if (r.tool === "shell_status" && r.bytes !== null) this.seen.set(ref, Math.max(this.seen.get(ref) ?? 0, Number(r.bytes)));
      }
    }
    for (const c of launching) c.limitMs = Math.max(0, SESSION_LIMITS.shellMs - this.usedMs(c.run));
  }

  /**
   * Returns once the workspace is ready. A parked one is resumed (a new pod, on its volume or rebuilt from the checkpoint);
   * one that is starting or seeding is waited for, up to the launcher's own limit. The wait ends at the workspace's wake (it left
   * its start: src/data/build/workspaces.ts moveWorkspaces) with READY_FALLBACK_MS behind it, or every READY_POLL_MS while wakes
   * do not reach the process.
   */
  private async untilReady(): Promise<void> {
    const from = Date.now();
    const watch = new WakeWatch(this.db, [wakeKey.workspace(this.workspaceId)]);
    try {
      for (;;) {
        const w = (await loadWorkspaces(this.db, { ids: [this.workspaceId] })).get(this.workspaceId);
        this.readyState = w?.state ?? null;
        if (w?.state === "ready") return;
        if (!w || w.state === "ended" || w.state === "failed") throw new Refused(`the workspace is ${w?.state ?? "gone"}${w?.error ? ` (${w.error})` : ""}; submit your work`);
        if (w.state === "parked" && !await resumeWorkspace(this.db, this.workspaceId)) throw new Refused(`the workspace could not be resumed${w.error ? ` (${w.error})` : ""}; submit your work`);
        if (Date.now() - from > READY_LIMIT_MS) throw new Error(`the workspace did not come back within ${Math.round(READY_LIMIT_MS / 60_000)} min (still ${w.state})`);
        // Never past the limit: a workspace that sends no wake times out at READY_LIMIT_MS, not a fallback later.
        await watch.wait(Math.min(wakeListening(this.db) ? READY_FALLBACK_MS : READY_POLL_MS, from + READY_LIMIT_MS + 1 - Date.now()));
      }
    } finally {
      watch.off();
    }
  }

  /** One call row of this workspace. */
  private async rowOf(id: number): Promise<WorkspaceCallRow | undefined> {
    return (await loadToolCalls(this.db, this.workspaceId, { id }))[0];
  }

  /**
   * Marks the row running once its exec starts. Its deadline is the exec's time limit, plus CALL_GRACE_MS, plus both tries of
   * the start (EXEC_START) of each of the call's `execs` (its `timeoutMs` covers all of them). Throws when the row is no longer open: the relay already failed it at its deadline, so the
   * call stops instead of running a command the model was told did not run.
   */
  private async begin(row: number, timeoutMs: number, n: number | null = null, execs = 1): Promise<void> {
    const at = new Date();
    const started = this.startedAt.get(row) ?? at.toISOString();
    this.startedAt.set(row, started);
    this.claimed.delete(row);
    const changed = await writeToolCall(this.db, this.workspaceId, row, ["queued", "running"],
      { state: "running", ...(n !== null ? { n } : {}), started_at: started, deadline_at: new Date(at.getTime() + timeoutMs + CALL_GRACE_MS + 2 * execs * EXEC_START.ms).toISOString() },
      { touch: at.toISOString(), touchWhen: "moved" });
    if (!changed) throw new Error("the call's deadline passed before its exec started, and it was already answered; it was not run");
  }

  /** Runs `ws <argv>` in the pod with the start deadline and its one retry (startedHelper); throws ExecStartError when neither try started. */
  private async exec(argv: string[], opts: ExecOptions): Promise<StartedRaw> {
    return await startedHelper(this.db, this.api, this.workspaceId, argv, opts);
  }

  /** Runs `f` holding one of its run's exec slots, then one of the workspace's; the waits for them end when `signal` fires. */
  private async slot<T>(row: number, f: () => Promise<T>, signal?: AbortSignal): Promise<T> {
    const run = this.runs.get(row) ?? null;
    let g = this.runGates.get(run);
    if (!g) this.runGates.set(run, g = new Gate(SESSION_LIMITS.execs, "the session's exec slots"));
    return await g.run(async () => await this.gate.run(f, signal), signal);
  }

  /** Runs `f` holding the path's lock (writes and edits to one path never overlap), then an exec slot; the waits end when `signal` fires. */
  private async onPath<T>(path: string, row: number, f: () => Promise<T>, signal?: AbortSignal): Promise<T> {
    const prev = this.pathLocks.get(path) ?? Promise.resolve();
    let release!: () => void;
    const held = new Promise<void>((r) => { release = r; });
    // A call that gives up waiting still holds its place: the calls after it wait for the ones before it.
    const mine = prev.then(() => held);
    this.pathLocks.set(path, mine);
    try {
      await unlessAborted(prev, signal, () => `another write or edit of ${path} is still running`);
      return await this.slot(row, f, signal);
    } finally {
      release();
      if (this.pathLocks.get(path) === mine) this.pathLocks.delete(path);
    }
  }

  private async run(name: WorkspaceToolName, a: Args, row: number, signal?: AbortSignal): Promise<Out> {
    switch (name) {
      case "shell": return await this.slot(row, () => this.shell(a, row), signal);
      case "shell_status": return await this.slot(row, () => this.shellStatus(a, row), signal);
      case "shell_kill": return await this.slot(row, () => this.shellKill(a, row), signal);
      case "read": return await this.slot(row, () => this.read(a, row), signal);
      case "write": { const p = podPath(a.path as string); return await this.onPath(p, row, () => this.write(p, a, row), signal); }
      case "edit": { const p = podPath(a.path as string); return await this.onPath(p, row, () => this.edit(p, a, row), signal); }
      case "glob": return await this.slot(row, () => this.glob(a, row), signal);
      case "grep": return await this.slot(row, () => this.grep(a, row), signal);
      case "app_start": return await this.slot(row, () => this.appStart(a, row), signal);
      case "app_stop": return await this.slot(row, () => this.appStop(a, row), signal);
      case "screenshot": return await this.slot(row, () => this.screenshot(a, row), signal);
      // Every exec slot: no foreground command or other call runs while cargo fetch rewrites Cargo.lock and CARGO_HOME.
      case "fetch_dependencies": return await this.gate.runAll(() => this.fetchDependencies(a, row), signal);
    }
  }

  // ---- shell -------------------------------------------------------------------

  /**
   * Shell time run `run` used; with `reserve`, its running foreground commands count their whole limit, so parallel calls do
   * not share the same remainder.
   */
  private usedMs(run: number | null, reserve = false, now = Date.now()): number {
    let ms = this.budgetOf(run).fgMs;
    for (const c of this.cmds.values()) {
      if (c.run === run) ms += c.endMs ?? (reserve && !c.background ? c.limitMs : Math.min(Math.max(0, now - c.startMs), c.limitMs));
    }
    return ms;
  }

  /** What command `c` is charged once the job sees it end: from its start to now, or to its kill when the job killed it, by the job's clock. */
  private ended(c: Cmd): number {
    const end = c.killMs !== undefined ? Math.min(Date.now(), c.killMs + KILL_GRACE_MS) : Date.now();
    c.endMs = Math.min(Math.max(0, end - c.startMs), c.limitMs + KILL_GRACE_MS);
    this.heavyEnded(c);
    return c.endMs;
  }

  /** A heavy command was seen ending: the workspace's CPU request goes back to idle once none runs (workspace-cpu.ts). */
  private heavyEnded(c: Cmd): void {
    if (!c.heavy) return;
    c.heavy = false;
    workspaceCpu.end(this.workspaceId);
  }

  /** Background commands running in the workspace, or of one run when `run` is given. */
  private runningBackground(run?: number | null): number {
    let k = 0;
    for (const c of this.cmds.values()) if (c.background && c.endMs === null && (run === undefined || c.run === run)) k++;
    return k;
  }

  /** Why a new background command of `run` may not start now, or null. */
  private backgroundFull(run: number | null): string | null {
    if (this.runningBackground(run) >= SESSION_LIMITS.background) return `${SESSION_LIMITS.background} background commands of this session are running`;
    if (this.runningBackground() >= WORKSPACE_LIMITS.background) return `${WORKSPACE_LIMITS.background} background commands are running in this workspace`;
    return null;
  }

  /** Asks the pod which commands not seen ending have ended, for the limits. */
  private async refresh(): Promise<void> {
    for (const c of this.cmds.values()) {
      if (c.endMs !== null || c.n === 0) continue;
      const r = await this.exec(["status", String(c.n), "--since", NO_OUTPUT], { maxOut: SMALL_OUT, timeoutMs: 30_000 });
      if (r.header?.kind === "status" && r.header.state !== "running") {
        this.ended(c);
        await this.slotEnded(c);
      } else if (r.header?.kind === "error" && r.header.code === "nocall") {
        if (await this.buildWaiting(c.n)) continue;
        c.endMs = 0;
        this.heavyEnded(c);
      }
    }
  }

  private async shell(a: Args, row: number): Promise<Out> {
    const cwd = a.cwd !== undefined ? podPath(a.cwd as string, "cwd") : SRC_ROOT;
    const background = a.background === true;
    const attached = await this.reattach(a, row, background);
    if (attached) return attached;
    const run = this.runs.get(row) ?? null;
    if (this.usedMs(run, true) >= SESSION_LIMITS.shellMs - 1000 || (background && this.backgroundFull(run))) await this.refresh();
    // No await from these checks until the command is in `cmds`, so parallel calls count each other.
    const leftSec = Math.floor((SESSION_LIMITS.shellMs - this.usedMs(run, true)) / 1000);
    if (leftSec < 1) throw new Refused(`the session's ${SESSION_LIMITS.shellMs / 3600_000} h of shell time are used up; submit your work`);
    const full = background ? this.backgroundFull(run) : null;
    if (full) throw new Refused(`${full}; wait for one with shell_status or end one with shell_kill`);
    const limitSec = background ? leftSec : Math.min(Number(a.timeout_sec ?? 120), leftSec);
    const cmd: Cmd = { n: 0, run, startMs: Date.now(), limitMs: limitSec * 1000, endMs: null, background };
    this.cmds.set(row, cmd);
    const timeoutMs = background ? 30_000 : limitSec * 1000 + JOB_GRACE_MS;
    const command = a.command as string;
    let r: WsRaw;
    try {
      cmd.n = await takeCallNumber(this.db, this.workspaceId);
      await this.begin(row, timeoutMs, cmd.n);
      cmd.build = runsInBuildPod(command, a.in_workspace === true) && await buildPodsOn(this.db) && await workspaceHelperBuilds(this.io());
      if (cmd.build) {
        // A background command never waits here: behind another build command it is not run, and a pod the quota refuses is
        // made later. A foreground one waits up to its bound.
        const until = background ? 0 : Date.now() + Math.min(cmd.limitMs, BUILD_FOREGROUND_WAIT_MS);
        const build: BuildCommand = { n: cmd.n, limitSec, cwd, command, ...(a.stdin !== undefined ? { stdin: a.stdin as string } : {}) };
        const started = await startBuildPod(this.io(), build, (why) => this.waiting(row, why, timeoutMs), until);
        // A pod the quota refuses, and a slot of the agent build share not free yet: the job goes on in the background.
        if ("bound" in started && (started.quota || started.slot)) {
          const waited = this.waits.get(row);
          this.waits.delete(row);
          await markCalls(this.db, [{ id: row, where: ["running"], set: { progress: null } }]);
          cmd.later = true;
          this.createLater(row, cmd, build, started.bound);
          const later: Later = {
            cwd, command, limitSec, ...(a.stdin !== undefined && { stdin: true as const }),
            ...(started.at && { pod: started.at.pod, baseCommit: started.at.baseCommit, restoredAt: started.at.restoredAt }),
          };
          if (background) return { text: JSON.stringify({ id: row }), acct: { bg: 1, limit: limitSec, later: 1 }, later };
          const q = this.queued(row, cmd, started.bound, waited?.since);
          return { ...q, acct: { ...q.acct, later: 1 }, later };
        }
        if ("text" in started || "bound" in started) {
          this.cmds.delete(row);
          if (this.waits.delete(row)) await markCalls(this.db, [{ id: row, where: ["running"], set: { progress: null } }]);
          if ("text" in started) return started;
          const rows = [...this.cmds].filter(([, c]) => started.behind?.includes(c.n)).map(([id]) => id);
          return { text: `not run: the workspace's other build command${rows.length ? ` (shell call ${rows.join(", ")})` : ""} is still running, and one build command runs at a time; follow it with shell_status, then run this command again`, isError: true };
        }
        cmd.slot = started.slot === true;
        if (background) return { text: JSON.stringify({ id: row }), acct: { bg: 1, limit: limitSec } };
        return await this.followBuild(row, cmd, timeoutMs, until);
      }
      // After begin: the row is running, so the launcher's pass does not lower the raise (workspace-launch.ts cpuPass).
      if (isHeavyCommand(command)) {
        cmd.heavy = true;
        await workspaceCpu.start(this.workspaceId, workspaceCpuIo(this.db, this.api, this.workspaceId));
      }
      const argv = ["run", String(cmd.n), String(limitSec), "--cwd", cwd, ...(background ? ["--background"] : []), "--", "bash", "-c", command];
      const ran = await this.exec(argv, { ...(a.stdin !== undefined ? { stdin: Buffer.from(a.stdin as string) } : {}), maxOut: RUN_OUT, timeoutMs });
      r = ran;
      // The second try of the start found the call number used: the first try did start the command after all. It is
      // followed, never run twice.
      if (ran.retried && ran.header?.kind === "error" && ran.header.code === "conflict") {
        if (background) return { text: JSON.stringify({ id: row }), acct: { bg: 1, limit: limitSec } };
        r = await this.follow(cmd, (await this.exec(["status", String(cmd.n), "--since", NO_OUTPUT], { maxOut: SMALL_OUT, timeoutMs: 30_000 })).header);
      }
    } catch (e) {
      this.cmds.delete(row);
      this.heavyEnded(cmd);
      throw e;
    }
    if (background) {
      if (r.header?.kind === "started") return { text: JSON.stringify({ id: row }), acct: { bg: 1, limit: limitSec } };
      this.cmds.delete(row);
      this.heavyEnded(cmd);
      return helperFailure(r, "the command did not start");
    }
    try {
      return await this.foregroundResult(row, cmd, r);
    } finally {
      this.heavyEnded(cmd);
    }
  }

  /** A shell row a restarted job already ran: picks the command up in the pod instead of running it again. */
  private async reattach(a: Args, row: number, background: boolean): Promise<Out | null> {
    if (this.claimed.has(row)) return null;
    const prior = await this.rowOf(row);
    if (prior?.state !== "running" || prior.n === null) return null;
    const n = Number(prior.n);
    const st = await this.exec(["status", String(n), "--since", NO_OUTPUT], { maxOut: SMALL_OUT, timeoutMs: 30_000 });
    // Run again only when the pod never saw the command and no build pod of it waits to run it; an unclear answer must not run it twice.
    const waiting = st.header?.kind === "error" && st.header.code === "nocall" ? (await buildPodOf(this.io(), n)) ?? remakeWait(this.io(), n) : null;
    if (st.header?.kind === "error" && st.header.code === "nocall" && !waiting) return null;
    if (st.header?.kind !== "status" && !waiting) return helperFailure(st, "the command's state in the workspace is unknown, so it was not run again");
    // A moved build pod's call keeps being copied back after the restart.
    if (st.header?.kind === "status" && st.header.state === "running") await resumeMoved(this.io(), n);
    if (background) return { text: JSON.stringify({ id: row }), acct: { bg: 1, limit: Math.round((this.cmds.get(row)?.limitMs ?? 0) / 1000) } };
    const startMs = prior.started_at ? Date.parse(prior.started_at) : Date.now();
    const cmd = this.cmds.get(row) ?? { n, run: this.runs.get(row) ?? null, startMs, limitMs: Number(a.timeout_sec ?? 120) * 1000, endMs: null, background: false };
    this.cmds.set(row, cmd);
    if (waiting) {
      cmd.build = true;
      return await this.followBuild(row, cmd, cmd.limitMs + JOB_GRACE_MS, Date.now() + Math.min(cmd.limitMs, BUILD_FOREGROUND_WAIT_MS));
    }
    return await this.foregroundResult(row, cmd, await this.follow(cmd, st.header));
  }

  /**
   * Follows foreground command `cmd`, which runs in the pod without this call's exec stream (a restart, or a start whose first
   * try did start it), from its status `h` until it ends or its limit passes, kills it then, and returns its final status.
   */
  private async follow(cmd: Cmd, h: WsHeader | null): Promise<WsRaw> {
    const n = cmd.n;
    const deadline = cmd.startMs + cmd.limitMs + JOB_GRACE_MS;
    while (h?.kind === "status" && h.state === "running" && Date.now() < deadline) {
      const wait = Math.min(300, Math.max(1, Math.ceil((deadline - Date.now()) / 1000)));
      h = (await this.exec(["status", String(n), "--wait", String(wait), "--since", NO_OUTPUT], { maxOut: SMALL_OUT, timeoutMs: wait * 1000 + JOB_GRACE_MS })).header;
    }
    if (h?.kind === "status" && h.state === "running") await this.killCall(cmd);
    return await this.exec(["status", String(n)], { maxOut: RUN_OUT, timeoutMs: 30_000 });
  }

  // ---- build pods (workspace-build.ts) ------------------------------------------

  private io() {
    return { db: this.db, api: this.api, workspaceId: this.workspaceId };
  }

  /** The wait each waiting row last recorded, and when its wait began. */
  private readonly waits = new Map<number, { since: number; why: string; noted: number }>();

  /** Records what call `row` waits for: its progress, and a deadline moved on, so the launcher neither parks the workspace nor fails the row. */
  private async waiting(row: number, why: string, timeoutMs: number): Promise<void> {
    const at = Date.now();
    const w = this.waits.get(row);
    if (w && w.why === why && at - w.noted < WAIT_NOTE_MS) return;
    this.waits.set(row, { since: w?.since ?? at, why, noted: at });
    await markCalls(this.db, [{ id: row, where: ["running"], set: { progress: why, deadline_at: new Date(at + timeoutMs + CALL_GRACE_MS + 2 * EXEC_START.ms).toISOString() } }]);
  }

  /**
   * A foreground command in its build pod: waits for the pod to run it (named waits), then for its status through the workspace
   * pod's helper, which reads the call's files on the volume. A pod still waiting at `until` is left to start on its own and the
   * command goes on in the background: the result says so and gives its call id for shell_status, so the session's tool call never
   * outlasts the Task Runner's progress cover. The command's time limit runs from its start in the pod; a pod that ends before its
   * command did (evicted, out of memory, deleted) ends the call with the reason.
   */
  private async followBuild(row: number, cmd: Cmd, timeoutMs: number, until: number): Promise<Out> {
    try {
      return await this.followBuildPod(row, cmd, timeoutMs, until);
    } finally {
      // Ended (its row is no longer a running command): its slot of the agent build share goes back.
      if (!this.cmds.has(row)) await this.slotEnded(cmd);
    }
  }

  /** Gives back the slot of the agent build share command `c`'s build pod holds, once. */
  private async slotEnded(c: Cmd): Promise<void> {
    if (!c.slot) return;
    try {
      await releaseAgentBuildSlot(this.db, this.workspaceId, c.n);
      c.slot = false;
    } catch (e) {
      // Kept for the next look at the command; the launcher's pass gives the slot back meanwhile.
      console.error(`workspace ${this.workspaceId} command ${c.n}: the agent build slot was not given back (the launcher's pass does): ${(e as Error)?.message ?? e}`);
    }
  }

  private async followBuildPod(row: number, cmd: Cmd, timeoutMs: number, until: number): Promise<Out> {
    const io = this.io();
    const started = await awaitBuildStart(io, cmd.n, (why) => this.waiting(row, why, timeoutMs), until);
    const waited = this.waits.get(row);
    this.waits.delete(row);
    if ("text" in started) {
      this.cmds.delete(row);
      return started;
    }
    if ("bound" in started) {
      await markCalls(this.db, [{ id: row, where: ["running"], set: { progress: null } }]);
      return this.queued(row, cmd, started.bound, waited?.since);
    }
    let note = waited ? `\n[waited ${seconds(Date.now() - waited.since)} for the build pod: ${waited.why}]` : "";
    if (waited) {
      cmd.startMs = Date.now();
      await markCalls(this.db, [{ id: row, where: ["running"], set: { progress: null, deadline_at: new Date(Date.now() + timeoutMs + CALL_GRACE_MS + 2 * EXEC_START.ms).toISOString() } }]);
    }
    const n = String(cmd.n);
    const deadline = () => cmd.startMs + cmd.limitMs + JOB_GRACE_MS;
    let h: WsHeader | null = null;
    const firstRead = Date.now();
    for (;;) {
      const st = await this.exec(["status", n, "--since", NO_OUTPUT], { maxOut: SMALL_OUT, timeoutMs: 30_000 });
      if (st.header?.kind !== "error" || st.header.code !== "nocall") {
        h = st.header;
        break;
      }
      let found: Awaited<ReturnType<typeof buildPodOf>>;
      try {
        found = await buildPodOf(io, cmd.n);
      } catch {
        // A failed read of the pod is read again; the command keeps running meanwhile.
        await new Promise((r) => setTimeout(r, 1000));
        continue;
      }
      // An ended moved pod, or no pod, while the mover makes the on-node pod again is not the call's end: the call waits for that pod.
      const remaking = found
        ? (found.pod.status?.phase === "Succeeded" || found.pod.status?.phase === "Failed") && buildCallWait(io, cmd.n, found) !== null
        : remakeWait(io, cmd.n) !== null;
      if ((found?.pod.status?.phase !== "Running" && !remaking) || Date.now() - firstRead > BUILD_CALL_START_MS) {
        // The pod may have run the call between the status read and the pod read.
        const again = await this.exec(["status", n, "--since", NO_OUTPUT], { maxOut: SMALL_OUT, timeoutMs: 30_000 });
        if (again.header?.kind !== "error" || again.header.code !== "nocall") {
          h = again.header;
          break;
        }
        if (found && found.pod.status?.phase === "Running") await this.killCall(cmd);
        this.cmds.delete(row);
        const log = found ? cleanOutput(Buffer.from(await this.api.podLog(found.ns, found.pod.metadata.name, BUILD_CONTAINER, 4096).catch(() => ""))).trim() : "";
        return { text: `failed: ${buildEnd(found?.pod)} without running the command${log ? `\n${log}` : ""}`, isError: true, infra: true };
      }
      await new Promise((r) => setTimeout(r, 1000));
    }
    while (h?.kind === "status" && h.state === "running" && Date.now() < deadline()) {
      const wait = Math.min(BUILD_STATUS_WAIT_SEC, Math.max(1, Math.ceil((deadline() - Date.now()) / 1000)));
      h = (await this.exec(["status", n, "--wait", String(wait), "--since", NO_OUTPUT], { maxOut: SMALL_OUT, timeoutMs: wait * 1000 + JOB_GRACE_MS })).header;
      if (h?.kind !== "status" || h.state !== "running") break;
      const found = await buildPodOf(io, cmd.n).catch(() => undefined);
      keepMoving(io, cmd.n, found?.pod);
      if (found === undefined || (found && found.pod.status?.phase === "Running" && !found.pod.metadata.deletionTimestamp)) continue;
      // The pod ended or is gone while the call's files say it runs: the command ended with it.
      h = (await this.exec(["status", n, "--since", NO_OUTPUT], { maxOut: SMALL_OUT, timeoutMs: 30_000 })).header;
      if (h?.kind === "status" && h.state === "running") {
        note += `\n[${buildEnd(found?.pod)} before the command ended]`;
        await this.exec(["kill", n], { maxOut: SMALL_OUT, timeoutMs: 30_000 });
      }
      break;
    }
    if (h?.kind === "status" && h.state === "running") await this.killCall(cmd);
    return await this.foregroundResult(row, cmd, await this.exec(["status", n], { maxOut: RUN_OUT, timeoutMs: 30_000 }), note);
  }

  /** For call `n` whose files are not on the volume yet: what it waits for while its build pod has not ended, or null (no such pod, or it ended). */
  private async buildWaiting(n: number): Promise<string | null> {
    const later = [...this.creating.values()].find((x) => x.n === n && !x.stopped && x.failed === null);
    if (later) return later.why;
    const found = await buildPodOf(this.io(), n).catch(() => null);
    const phase = found?.pod.status?.phase;
    if (!found) return remakeWait(this.io(), n);
    // An ended moved pod whose mover makes the on-node pod again is still a wait; any other ended pod is not.
    if (phase === "Succeeded" || phase === "Failed") return buildCallWait(this.io(), n, found);
    return buildCallWait(this.io(), n, found) ?? "the build pod is starting the command";
  }

  /**
   * Kills command `c`: in its build pod when it has one that has not ended, else in the workspace pod (its own commands, and a
   * build pod's command whose pod is gone, which its helper marks ended without signalling).
   */
  private async killCall(c: Pick<Cmd, "n" | "build" | "later">): Promise<WsRaw> {
    if (c.later) this.killing.add(c.n);
    const later = [...this.creating.values()].find((x) => x.n === c.n);
    if (later) {
      later.stopped = true;
      await later.done;
      // The pod may have been made just before the stop.
      const r = await stopBuildCall(this.io(), c.n).catch(() => "none" as const);
      return r !== "none" ? r : await markKilled(this.io(), c.n);
    }
    if (c.build !== false) {
      let r: WsRaw | "none";
      try {
        r = await stopBuildCall(this.io(), c.n);
      } catch (e) {
        // Not "none": the build pod may still run the command, so the workspace's helper must not mark it ended.
        return { header: null, body: Buffer.alloc(0), stderr: "", truncated: false, error: `the build pod could not be stopped: ${cleanOutput(Buffer.from(e instanceof Error ? e.message : String(e))).slice(0, 300)}` };
      }
      if (r !== "none") return r;
    }
    const r = await this.exec(["kill", String(c.n)], { maxOut: SMALL_OUT, timeoutMs: 30_000 });
    // A command whose build pod a restart left unmade never runs: its call is marked killed and its slot or place goes back.
    if (c.later && r.header?.kind === "error" && r.header.code === "nocall") {
      await releaseAgentBuildSlot(this.db, this.workspaceId, c.n);
      return await markKilled(this.io(), c.n);
    }
    return r;
  }

  /** Commands whose build pod the namespace's quota refused or that wait for an agent build slot, by row: the job goes on making the pod in the background. */
  private readonly creating = new Map<number, { n: number; why: string; stopped: boolean; failed: string | null; notRun: boolean; done: Promise<void> }>();

  /** The calls of commands waiting for a build pod that a kill reached (killCall): a relaunch that was reading meanwhile does not make their pod. */
  private readonly killing = new Set<number>();

  /**
   * Goes on making command `cmd`'s build pod, which the namespace's quota refused or which waits for a slot of the agent build
   * share, until the quota lets it or a slot is granted, the workspace leaves its pod or the command is killed; once made, the
   * pod runs the command on its own, and the command's shell time counts from then.
   */
  private createLater(row: number, cmd: Cmd, build: BuildCommand, why: string): void {
    const entry = { n: cmd.n, why, stopped: false, failed: null as string | null, notRun: false, done: Promise.resolve() };
    entry.done = (async () => {
      const r = await startBuildPod(this.io(), build, async (w) => { entry.why = w; }, Infinity, () => entry.stopped)
        .catch((e: unknown) => ({ text: `failed: ${cleanOutput(Buffer.from(e instanceof Error ? e.message : String(e))).slice(0, 300)}`, isError: true as const }));
      if ("name" in r) {
        cmd.startMs = Date.now();
        cmd.slot = r.slot === true;
      }
      if ("text" in r && !entry.stopped) entry.failed = r.text;
      else this.creating.delete(row);
    })();
    this.creating.set(row, entry);
  }

  /**
   * Shell call `id` (call `n`), whose build pod an earlier job went on making (Later on its row) and which has no call files: a
   * restart lost that wait. Makes its pod again, as createLater, unless a pod of it exists, the command was seen ending, or
   * the workspace left the tree it was queued for (a new pod, a new commit): then the command is not run, its slot or place
   * goes back, its call is marked killed and shell_status says it never started (relaunchOnce). A command found not run so
   * (its row keeps the reason) reads as not run again even when it was seen ending. Returns whether it now waits
   * for its pod. Calls that come while one runs share it, so a command gets one loop that makes its pod, which a kill stops.
   */
  private relaunch(id: number, n: number): Promise<boolean> {
    const pending = this.relaunching.get(id);
    if (pending) return pending;
    const p = this.relaunchOnce(id, n).finally(() => {
      if (this.relaunching.get(id) === p) this.relaunching.delete(id);
    });
    this.relaunching.set(id, p);
    return p;
  }

  /** The relaunch of each shell call under way, by row. */
  private readonly relaunching = new Map<number, Promise<boolean>>();

  /**
   * relaunch, once. A command whose workspace left the tree it was queued for (a new pod, a new commit) is not run: the wait
   * that would have ended it so was lost with the restart. Its slot or place goes back, its call is marked killed so no later
   * job makes its pod, and shell_status reports why it never started, charging nothing.
   */
  private async relaunchOnce(id: number, n: number): Promise<boolean> {
    if (this.creating.has(id)) return true;
    const c = this.cmds.get(id);
    if (!c?.later) return false;
    const row = await this.rowOf(id);
    const later = laterOf(row?.result ?? null);
    if (later?.notRun !== undefined) {
      // Found not run by an earlier job: the row says so, also for a command a read already saw ending (load set its end
      // from that read's row). The call is marked killed again when that failed, and the reason is told again.
      await markKilled(this.io(), n).catch((e: unknown) => console.error(`workspace ${this.workspaceId} command ${n}: the call was not marked killed: ${(e as Error)?.message ?? e}`));
      this.notRun(id, n, c, later.notRun);
      return false;
    }
    if (c.endMs !== null) return false;
    if (!later || (await buildPodOf(this.io(), n).catch(() => undefined)) !== null || remakeWait(this.io(), n) !== null) return false;
    const changed = later.pod === undefined ? null : await buildTreeChange(this.io(), { pod: later.pod, baseCommit: later.baseCommit ?? null, restoredAt: later.restoredAt ?? null }).catch(() => undefined);
    // An unread workspace: the next look tries again.
    if (changed === undefined) return false;
    // A kill that came while the reads ran has settled the command: no loop and no pod.
    if (c.endMs !== null || this.killing.has(n) || this.creating.has(id)) return false;
    if (changed !== null) {
      await releaseAgentBuildSlot(this.db, this.workspaceId, n).catch((e: unknown) => console.error(`workspace ${this.workspaceId} command ${n}: the agent build slot was not given back (the launcher's pass does): ${(e as Error)?.message ?? e}`));
      // The row keeps the reason, so an unmarked call (a failed exec) still reads as not run, here and after a restart.
      await markKilled(this.io(), n).catch((e: unknown) => console.error(`workspace ${this.workspaceId} command ${n}: the call was not marked killed: ${(e as Error)?.message ?? e}`));
      if (row) {
        await markCalls(this.db, [{ id, set: { result: JSON.stringify({ ...JSON.parse(row.result ?? "{}"), later: { ...later, notRun: changed } }) } }])
          .catch((e: unknown) => console.error(`workspace ${this.workspaceId} command ${n}: the not-run reason was not stored: ${(e as Error)?.message ?? e}`));
      }
      this.notRun(id, n, c, changed);
      return false;
    }
    c.build = true;
    this.createLater(id, c, { n, limitSec: later.limitSec, cwd: later.cwd, command: later.command, ...(later.stdin && { stdinKept: true as const }) }, "the build pod is being made again after a runner restart");
    return true;
  }

  /** Notes that command `c` (row `id`, call `n`) never ran, for `why`: it is charged nothing, and shell_status says why until the job ends. */
  private notRun(id: number, n: number, c: Cmd, why: string): void {
    c.endMs = 0;
    this.creating.set(id, { n, why, stopped: false, failed: why, notRun: true, done: Promise.resolve() });
  }

  /** Why command `id`, whose call is marked killed, never ran: this job saw it (notRun), or its row says so. */
  private async notRunReason(id: number): Promise<string | undefined> {
    const entry = this.creating.get(id);
    if (entry) return entry.notRun ? entry.failed ?? undefined : undefined;
    if (!this.cmds.get(id)?.later) return undefined;
    return laterOf((await this.rowOf(id).catch(() => undefined))?.result ?? null)?.notRun;
  }

  /**
   * After a restart: makes again the build pods an earlier job went on making for this workspace's commands and lost (relaunch),
   * so a command waiting for an agent build slot asks again before its place in line lapses.
   */
  async resumeBuilds(): Promise<void> {
    await (this.loaded ??= this.load().catch((e: unknown) => {
      this.loaded = null;
      throw e;
    }));
    for (const [id, c] of [...this.cmds]) {
      if (!c.later || c.endMs !== null || this.creating.has(id)) continue;
      const st = await this.exec(["status", String(c.n), "--since", NO_OUTPUT], { maxOut: SMALL_OUT, timeoutMs: 30_000 });
      if (st.header?.kind === "error" && st.header.code === "nocall") await this.relaunch(id, c.n);
    }
  }

  /** A foreground command handed back to the session while its build pod waits: it goes on in the background. */
  private queued(row: number, cmd: Cmd, why: string, since: number | undefined): Out {
    cmd.background = true;
    cmd.startMs = Date.now();
    const waitedFor = since !== undefined ? ` after ${seconds(Date.now() - since)}` : "";
    return {
      text: `queued: ${why}${waitedFor}. The command has not started; it starts on its own when there is room, and nothing was cancelled. ` +
        `It now runs in the background as shell call ${row}: check it with shell_status {"id": ${row}}, which reports the wait and then the command's output and exit status.`,
      acct: { bg: 1, limit: Math.round(cmd.limitMs / 1000) },
    };
  }

  /** The result of a foreground command from its final status; one the job lost track of is killed first. */
  private async foregroundResult(row: number, cmd: Cmd, r: WsRaw, note = ""): Promise<Out> {
    if (r.header?.kind !== "status") {
      if (r.header?.kind === "error") {
        this.cmds.delete(row);
        return helperFailure(r, "the command did not run");
      }
      // The stream ended without the helper's answer (the job's deadline, a lost connection): stop the command and
      // report what it wrote.
      note += `\n[the exec stream ended early (${r.error ?? "no answer"}); the command was stopped]`;
      await this.killCall(cmd);
      r = await this.exec(["status", String(cmd.n)], { maxOut: RUN_OUT, timeoutMs: 30_000 });
      if (r.header?.kind !== "status") return helperFailure(r, "the command's state is unknown");
    }
    const h = r.header;
    this.cmds.delete(row);
    const ms = Math.max(h.ms, Date.now() - cmd.startMs);
    this.budgetOf(cmd.run).fgMs += ms;
    this.seen.set(row, h.bytes);
    const body = cleanOutput(cutMiddle(r.body, OUTPUT_CAP + 2048));
    return { text: `${statusLine(h)}${note}\n${body || "(no output)"}`, acct: { ms, bytes: h.bytes } };
  }

  /** The `ws` call number of shell call `id` of this workspace. */
  private async shellCall(id: number): Promise<number> {
    const r = await this.rowOf(id);
    if (r?.tool !== "shell" || r.n === null) throw new Refused(`there is no shell call ${id} in this workspace`);
    return Number(r.n);
  }

  private async shellStatus(a: Args, row: number): Promise<Out> {
    const id = a.id as number;
    const n = await this.shellCall(id);
    const wait = Number(a.wait_sec ?? 0);
    const timeoutMs = wait * 1000 + JOB_GRACE_MS;
    await this.begin(row, timeoutMs);
    const from = Date.now();
    let r = await this.exec(["status", String(n), "--wait", String(wait), "--since", String(this.seen.get(id) ?? 0)], { maxOut: RUN_OUT, timeoutMs });
    if (r.header?.kind === "error" && r.header.code === "nocall") await this.relaunch(id, n);
    // A background command whose build pod has not started it: the wait is its status, until wait_sec has passed.
    let waitedForPod = false;
    for (let why: string | null; r.header?.kind === "error" && r.header.code === "nocall" && (why = await this.buildWaiting(n));) {
      const left = wait * 1000 - (Date.now() - from);
      if (left <= 0) return { text: `${why}; the command has not started`, acct: { ref: id, ms: 0, bytes: 0, ended: 0 } };
      await new Promise((res) => setTimeout(res, Math.min(2000, left)));
      waitedForPod = true;
      r = await this.exec(["status", String(n), "--since", String(this.seen.get(id) ?? 0)], { maxOut: RUN_OUT, timeoutMs: 30_000 });
    }
    // The build pod started the command during the wait: the rest of wait_sec waits for its end, as a read in the workspace
    // pod does, so a command that ends within wait_sec comes back in one read with all its output and exit status.
    const left = wait * 1000 - (Date.now() - from);
    if (waitedForPod && r.header?.kind === "status" && r.header.state === "running" && left > 0) {
      r = await this.exec(["status", String(n), "--wait", String(Math.min(300, Math.ceil(left / 1000))), "--since", String(this.seen.get(id) ?? 0)], { maxOut: RUN_OUT, timeoutMs: left + JOB_GRACE_MS });
    }
    // A command whose pod was never made: no call files, or the call marked killed when it was not run (relaunchOnce). With
    // no call files, the not-run reason on its row also counts (an unmarked call this job holds no entry for).
    const entry = this.creating.get(id);
    const lost = r.header?.kind === "error" && r.header.code === "nocall" ? entry?.failed ?? await this.notRunReason(id)
      : r.header?.kind === "status" && r.header.state === "killed" ? await this.notRunReason(id) : null;
    if (lost) {
      // A not-run reason stays for the next look; a failed create's is told once.
      if (!entry?.notRun) this.creating.delete(id);
      const c = this.cmds.get(id);
      if (c) c.endMs = 0;
      return { text: `${lost} (the command never started)`, isError: true, acct: { ref: id, ms: 0, ended: 1 } };
    }
    if (r.header?.kind !== "status") return helperFailure(r, "no status");
    const h = r.header;
    const ended = h.state !== "running";
    // A command known to run in the workspace pod has no moved pod; one a restarted job rebuilt from its row may have.
    if (!ended && this.cmds.get(id)?.build !== false) await resumeMoved(this.io(), n);
    const c = this.cmds.get(id);
    // Charged once, when first seen ending: a later read (one that reads a never-started call killed) charges the same.
    const ms = c && ended ? c.endMs ?? this.ended(c) : h.ms;
    if (c && ended) await this.slotEnded(c);
    this.seen.set(id, h.bytes);
    const body = cleanOutput(cutMiddle(r.body, OUTPUT_CAP + 2048));
    return { text: `${statusLine(h)}, ${h.bytes} bytes of output in all\n${body || "(no new output)"}`, acct: { ref: id, ms, bytes: h.bytes, ended: ended ? 1 : 0 } };
  }

  /**
   * Kills the shell commands of `rows` (shell calls of this workspace) that the session has not seen end, foreground and
   * background: the calls of a model run that was stopped or lost, whose session will never read them and whose builds would
   * hold cargo's locks against the next run. Each kill is recorded as a shell_kill row of the command's run with the time
   * charged, so a session rebuilt after a restart charges the command up to its kill. Errors are left to the pod's own limits.
   * Returns the commands it killed.
   */
  async stopShells(rows: readonly number[]): Promise<number> {
    await (this.loaded ??= this.load().catch((e: unknown) => {
      this.loaded = null;
      throw e;
    }));
    const kills: Parameters<typeof addWorkspaceCalls>[1] = [];
    for (const row of rows) {
      const c = this.cmds.get(row);
      if (!c || c.endMs !== null || c.n === 0) continue;
      const at = new Date().toISOString();
      c.killMs = Date.now();
      const r = await this.killCall(c).catch(() => null);
      if (r?.header?.kind !== "status") continue;
      const result: Out = { text: `${statusLine(r.header)}: its model run had ended`, acct: { ref: row, ms: this.ended(c), ended: 1 } };
      await this.slotEnded(c);
      kills.push({
        workspace_id: this.workspaceId, n: null, run_id: c.run, tool: "shell_kill", args: JSON.stringify({ id: row }), state: "done", result: JSON.stringify(result),
        created_at: at, started_at: at, deadline_at: null, finished_at: new Date().toISOString(),
      });
    }
    if (kills.length) await addWorkspaceCalls(this.db, kills);
    return kills.length;
  }

  private async shellKill(a: Args, row: number): Promise<Out> {
    const id = a.id as number;
    const n = await this.shellCall(id);
    await this.begin(row, 30_000);
    const known = this.cmds.get(id);
    const r = await this.killCall({ n, build: known?.build, later: known?.later });
    if (r.header?.kind !== "status") return helperFailure(r, "no status");
    const h = r.header;
    const ended = h.state !== "running";
    if (!ended && this.cmds.get(id)?.build !== false) await resumeMoved(this.io(), n);
    const c = this.cmds.get(id);
    // A command that never ran is charged nothing, as shell_status charges it (and one charged already, as it was).
    if (c && ended && c.endMs === null && await this.notRunReason(id) !== undefined) c.endMs = 0;
    const ms = c && ended ? c.endMs ?? this.ended(c) : h.ms;
    if (c && ended) await this.slotEnded(c);
    return { text: statusLine(h), acct: { ref: id, ms, ended: ended ? 1 : 0 } };
  }

  // ---- dependencies --------------------------------------------------------------

  private async fetchDependencies(a: Args, row: number): Promise<Out> {
    const dir = a.path !== undefined ? podPath(a.path as string) : SRC_ROOT;
    // A call number marks the row as one a restarted job hands back to the session, which finds its fetch pod again.
    await this.begin(row, DEPENDENCIES_CALL_MS, await this.callNumber(row));
    const { infra, ...r } = await fetchDependencies(this.db, this.api, this.workspaceId, row, dir, { readOnly: await this.readOnly(row) });
    // A failure of AutoCraft's own layers is marked on the row, which the session's end reads (dependencyFetchDown).
    return infra ? { ...r, infra: true, layer: infra.layer } : r;
  }

  /** Whether the row's session may not change the tree: its run's call allows neither write nor edit (a review session). */
  private async readOnly(row: number): Promise<boolean> {
    const run = this.runs.get(row) ?? null;
    const tools = run === null ? null : await loadRunAllowedTools(this.db, run);
    return tools !== null && !tools.includes(`mcp__${WORKSPACE_SERVER}__write`) && !tools.includes(`mcp__${WORKSPACE_SERVER}__edit`);
  }

  // ---- files -------------------------------------------------------------------

  private async read(a: Args, row: number): Promise<Out> {
    const p = podPath(a.path as string);
    const offset = Number(a.offset ?? 1);
    const limit = Number(a.limit ?? 2000);
    await this.begin(row, 60_000);
    const r = await this.exec(["read", p, String(offset), String(limit), String(IMAGE_EDGE)], { maxOut: IMAGE_MAX_BYTES + SMALL_OUT, timeoutMs: 60_000 });
    const h = r.header;
    if (h?.kind === "error") {
      if (h.code === "binary") {
        const [bytes, ...type] = h.message.split(" ");
        return { text: `${p} is a binary file (${bytes} bytes, ${type.join(" ")}); look at it with shell`, isError: true };
      }
      return { text: h.message || h.code, isError: true };
    }
    if (h?.kind !== "ok") return helperFailure(r, "read");
    if (h.fields[0] === "image") {
      const b = this.budget(row);
      if (b.images >= SESSION_IMAGES) throw new Refused(`the session's ${SESSION_IMAGES} images are used up`);
      const out = this.image(p, h.fields.slice(1).map(Number), r);
      if (out.images) {
        b.images++;
        out.acct = { images: 1 };
      }
      return out;
    }
    if (h.fields[0] !== "text") return helperFailure(r, "read");
    const total = Number(h.fields[1]);
    let body = r.body;
    // Past the helper's byte cap the last line may be partial: drop it and say where to read on.
    if (body.length >= READ_BYTES) body = body.subarray(0, body.lastIndexOf(0x0a) + 1);
    const lines = cleanOutput(body).split("\n");
    if (lines.at(-1) === "") lines.pop();
    if (!lines.length) return { text: total === 0 ? `${p} is empty` : `${p} has ${total} lines; offset ${offset} is past the end` };
    const text = lines.map((l, i) => `${String(offset + i).padStart(6)}\t${l.length > READ_LINE_CHARS ? `${l.slice(0, READ_LINE_CHARS)} [line cut]` : l}`).join("\n");
    const last = offset + lines.length - 1;
    return { text: last < total ? `${text}\n[lines ${offset}-${last} of ${total}; read on with offset ${last + 1}]` : text };
  }

  private image(p: string, [bytes, w, hgt, ow, oh]: number[], r: WsRaw): Out {
    const b = r.body;
    if (r.truncated || b.length !== bytes) return { text: `failed: the image of ${p} was cut in transfer`, isError: true };
    const mime = imageMime(b);
    if (!mime) return { text: `failed: what the pod sent for ${p} is not a PNG, JPEG, GIF or WebP image`, isError: true };
    if (b.length > IMAGE_MAX_BYTES) return { text: `refused: the image of ${p} is ${b.length} bytes`, isError: true };
    const s = imageSize(b, mime);
    if (!s) return { text: `failed: the size of the image of ${p} cannot be read`, isError: true };
    if (Math.max(s.w, s.h) > IMAGE_EDGE) return { text: `failed: the image of ${p} was not scaled (${s.w}x${s.h})`, isError: true };
    const scaled = ow !== w || oh !== hgt;
    return { text: `${p}: ${mime}, ${ow}x${oh}${scaled ? ` (scaled from ${w}x${hgt})` : ""}, ${b.length} bytes`, images: [{ data: b.toString("base64"), mimeType: mime }] };
  }

  private async write(p: string, a: Args, row: number): Promise<Out> {
    await this.begin(row, 60_000);
    const r = await this.exec(["put", p], { stdin: Buffer.from(a.content as string), maxOut: SMALL_OUT, timeoutMs: 60_000 });
    if (r.header?.kind !== "ok") return helperFailure(r, `cannot write ${p}`);
    const [bytes, sha] = r.header.fields;
    return { text: `wrote ${bytes} bytes to ${p} (sha256 ${sha})` };
  }

  private async edit(p: string, a: Args, row: number): Promise<Out> {
    const from = a.old_string as string;
    const to = a.new_string as string;
    if (!from) throw new Refused("old_string is empty; use write to create or replace a whole file");
    if (from === to) throw new Refused("old_string and new_string are the same");
    // Up to three execs, each with its own time limit and start tries: the read, the write, and the read after a conflict on a retried write.
    await this.begin(row, 3 * 60_000, null, 3);
    const cur = await this.exec(["cat", p, String(FILE_MAX_BYTES)], { maxOut: FILE_MAX_BYTES + SMALL_OUT, timeoutMs: 60_000 });
    const h = cur.header;
    if (h?.kind === "error" && h.code === "nofile") throw new Refused(`${h.message}; create it with write`);
    if (h?.kind === "error" && h.code === "toolarge") throw new Refused(`${p} is ${h.message}; edit files up to ${FILE_MAX_BYTES} bytes, or change it with shell`);
    if (h?.kind !== "ok") return helperFailure(cur, `cannot read ${p}`);
    const [bytes, sha] = h.fields;
    if (cur.truncated || cur.body.length !== Number(bytes) || createHash("sha256").update(cur.body).digest("hex") !== sha) return { text: `failed: ${p} was cut in transfer`, isError: true };
    let text: string;
    try {
      text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(cur.body);
    } catch {
      throw new Refused(`${p} is not UTF-8 text; change it with shell`);
    }
    if (text.includes("\0")) throw new Refused(`${p} is a binary file; change it with shell`);
    const replaced = replaceText(text, from, to, a.replace_all === true);
    if (typeof replaced === "string") throw new Refused(`${replaced} in ${p}`);
    const next = Buffer.from(replaced.text);
    if (next.length > FILE_MAX_BYTES) throw new Refused(`the edit would make ${p} larger than ${FILE_MAX_BYTES} bytes`);
    const put = await this.exec(["put", p, "--expect", sha!], { stdin: next, maxOut: SMALL_OUT, timeoutMs: 60_000 });
    if (put.header?.kind === "error" && put.header.code === "conflict") {
      // The write's second try found the file changed: by its own first try, when the file now holds the edit.
      const now = put.retried ? await this.exec(["cat", p, String(FILE_MAX_BYTES)], { maxOut: FILE_MAX_BYTES + SMALL_OUT, timeoutMs: 60_000 }) : null;
      const nextSha = createHash("sha256").update(next).digest("hex");
      if (now?.header?.kind === "ok" && now.header.fields[1] === nextSha) {
        return { text: `replaced ${replaced.count} ${replaced.count === 1 ? "occurrence" : "occurrences"} in ${p}; ${next.length} bytes (sha256 ${nextSha})` };
      }
      throw new Refused(`${p} changed while the edit ran; read it again and redo the edit`);
    }
    if (put.header?.kind !== "ok") return helperFailure(put, `cannot write ${p}`);
    return { text: `replaced ${replaced.count} ${replaced.count === 1 ? "occurrence" : "occurrences"} in ${p}; ${put.header.fields[0]} bytes (sha256 ${put.header.fields[1]})` };
  }

  // ---- search ------------------------------------------------------------------

  /** `rg` in the pod with a line limit; the text of its output with what was cut noted. */
  private async rg(path: string, limit: number, rgArgs: string[], row: number, none: string, noun: string): Promise<Out> {
    await this.begin(row, 60_000 + JOB_GRACE_MS);
    const r = await this.exec(["rg", path, "60", String(limit), "--", ...rgArgs], { maxOut: OUTPUT_CAP + SMALL_OUT, timeoutMs: 60_000 + JOB_GRACE_MS });
    if (r.header?.kind === "error") return { text: r.header.message || r.header.code, isError: true };
    if (r.header?.kind !== "ok") return helperFailure(r, "search");
    const [rc, lines] = r.header.fields.map(Number) as [number, number];
    let body = r.body;
    const cut = body.length >= OUTPUT_CAP;
    if (cut) body = body.subarray(0, body.lastIndexOf(0x0a) + 1);
    const text = cleanOutput(body).replace(/\n$/, "");
    const timedOut = rc === 124 || rc === 137;
    if (rc === 1 && !text) return { text: none };
    if (rc !== 0 && rc !== 1 && rc !== 141 && !timedOut) return { text: text || `search failed with exit ${rc}`, isError: true };
    const shown = text ? text.split("\n").length : 0;
    const notes = [
      ...(timedOut ? ["the search hit its 60 s limit"] : []),
      ...(shown < lines ? [`${shown} of ${rc === 141 ? "more than " : ""}${lines} ${noun}${cut ? "; output cut at 30 KiB" : ""}`] : []),
    ];
    return { text: `${text}${notes.length ? `\n[${notes.join("; ")}]` : ""}` };
  }

  private async glob(a: Args, row: number): Promise<Out> {
    const dir = a.path !== undefined ? podPath(a.path as string) : SRC_ROOT;
    return await this.rg(dir, GLOB_LIMIT, ["--files", "--hidden", "--glob", a.pattern as string, "--glob", "!.git", "--sortr", "modified"], row, "no files match", "files, newest first");
  }

  private async grep(a: Args, row: number): Promise<Out> {
    const path = a.path !== undefined ? podPath(a.path as string) : SRC_ROOT;
    const mode = (a.output_mode as string | undefined) ?? "files_with_matches";
    const context = Number(a.context ?? 0);
    const args = [
      "--hidden",
      ...(a.glob !== undefined ? ["--glob", a.glob as string] : []), "--glob", "!.git",
      ...(a.type !== undefined ? ["--type", a.type as string] : []),
      ...(a.case_insensitive === true ? ["-i"] : []),
      ...(a.multiline === true ? ["-U", "--multiline-dotall"] : []),
      ...(mode === "files_with_matches" ? ["-l", "--sortr", "modified"] : mode === "count" ? ["-c", "--sort", "path"]
        : ["-n", "--sort", "path", "--max-columns", "2000", "--max-columns-preview", ...(context > 0 ? ["-C", String(context)] : [])]),
      "-e", a.pattern as string,
    ];
    return await this.rg(path, Number(a.head_limit ?? 250), args, row, "no matches", "lines");
  }

  // ---- apps --------------------------------------------------------------------

  /** Row `row`'s `ws` call number: the one it already has (a resumed job runs the row again), else a new one. */
  private async callNumber(row: number): Promise<number> {
    const r = this.claimed.has(row) ? null : await this.rowOf(row);
    return r?.n != null ? Number(r.n) : await takeCallNumber(this.db, this.workspaceId);
  }

  /** The `ws` call number of app `id` (its app_start row) of this workspace. */
  private async appCall(id: number): Promise<number> {
    const r = await this.rowOf(id);
    if (r?.tool !== "app_start" || r.n === null) throw new Refused(`there is no app ${id} in this workspace`);
    return Number(r.n);
  }

  /** The app id (app_start row) of `ws` call number `n`. */
  private async appId(n: number): Promise<number | null> {
    const r = (await loadToolCalls(this.db, this.workspaceId, { tool: "app_start", n }))[0];
    return r ? Number(r.id) : null;
  }

  private async appStart(a: Args, row: number): Promise<Out> {
    const binary = podPath(a.binary as string, "binary");
    const env = Object.entries((a.env as Record<string, string> | undefined) ?? {}).map(([k, v]) => `${k}=${v}`);
    const n = await this.callNumber(row);
    await this.begin(row, APP_START_MS, n);
    const argv = ["app-start", String(n), String(a.scale ?? 1), binary, String(env.length), ...env, "--", ...((a.args as string[] | undefined) ?? [])];
    const r = await this.exec(argv, { maxOut: SMALL_OUT, timeoutMs: APP_START_MS });
    const h = r.header;
    if (h?.kind === "error") {
      if (h.code === "limit") throw new Refused(h.message);
      return { text: h.message || h.code, isError: true };
    }
    if (h?.kind !== "ok") return helperFailure(r, "the app did not start");
    const log = appLog(n);
    const [what, ...f] = h.fields;
    const tail = cleanOutput(r.body).replace(/\n$/, "");
    const restarted = f.at(-1) === "1" ? "\n[the display had stopped; it was started again, so earlier apps are gone]" : "";
    if (what === "app" && f.length === 7) {
      const [pid, window, x, y, w, hgt] = f;
      return { text: `${JSON.stringify({ app: row, pid: Number(pid), window, geometry: { x: Number(x), y: Number(y), w: Number(w), h: Number(hgt) }, log })}${restarted}` };
    }
    if (what === "exited") return { text: `the app exited with code ${f[0]} before it opened a window; the end of ${log}:\n${tail || "(empty)"}`, isError: true };
    if (what === "nowindow") {
      return { text: `${JSON.stringify({ app: row, pid: f[0] === "-" ? null : Number(f[0]), window: null, log })}${restarted}\n[no window after 30 s; the app runs on: look with screenshot, or end it with app_stop]\n${tail}` };
    }
    return helperFailure(r, "the app did not start");
  }

  private async appStop(a: Args, row: number): Promise<Out> {
    const id = a.app as number;
    const n = await this.appCall(id);
    await this.begin(row, APP_STOP_MS);
    const r = await this.exec(["app-stop", String(n), ...(a.force === true ? ["--force"] : [])], { maxOut: SMALL_OUT, timeoutMs: APP_STOP_MS });
    if (r.header?.kind !== "ok" || r.header.fields[0] !== "stopped") return helperFailure(r, `app ${id} did not stop`);
    const [, code, was] = r.header.fields;
    const tail = cleanOutput(r.body).replace(/\n$/, "");
    if (code === "-") return { text: `app ${id} did not stop after SIGKILL; the end of ${appLog(n)}:\n${tail || "(empty)"}`, isError: true };
    return { text: `app ${id} ${was === "1" ? "stopped" : "had already exited"}: exit code ${code}; the end of ${appLog(n)}:\n${tail || "(empty)"}` };
  }

  private async screenshot(a: Args, row: number): Promise<Out> {
    const target = a.app !== undefined ? await this.appCall(a.app as number) : 0;
    const region = a.region as Rect | undefined;
    // Taken before the exec, so parallel shots cannot pass the limit together; given back when no image comes.
    const b = this.budget(row);
    if (b.images >= SESSION_IMAGES) throw new Refused(`the session's ${SESSION_IMAGES} images are used up`);
    b.images++;
    let out: Out | undefined;
    try {
      out = await this.shot(target, region, Number(a.max_edge ?? IMAGE_EDGE), row);
      return out;
    } finally {
      if (!out?.images) b.images--;
    }
  }

  private async shot(target: number, region: Rect | undefined, maxEdge: number, row: number): Promise<Out> {
    const n = await this.callNumber(row);
    await this.begin(row, SHOT_MS, n);
    const argv = ["shot", String(n), String(target), String(maxEdge), ...(region ? ["--region", String(region.x), String(region.y), String(region.w), String(region.h)] : [])];
    const r = await this.exec(argv, { maxOut: IMAGE_MAX_BYTES + SMALL_OUT, timeoutMs: SHOT_MS });
    const h = r.header;
    if (h?.kind === "error") return { text: h.message || h.code, isError: true };
    if (h?.kind !== "ok" || h.fields[0] !== "shot" || h.fields.length !== 12) return helperFailure(r, "screenshot");
    const [, appN, window, x, y, w, hgt, ...img] = h.fields;
    const id = appN === "0" ? null : await this.appId(Number(appN));
    const what = appN === "0" ? `the screen (${w}x${hgt})` : `app ${id ?? `#${appN}`}, window ${window} (${w}x${hgt} at ${x},${y})`;
    const shot = this.image(`${WORK_ROOT}/.ws/shots/${n}.png`, img.map(Number), r);
    if (!shot.images) return shot;
    return { ...shot, text: `${what}${region ? `, region ${region.w}x${region.h} at ${region.x},${region.y}` : ""}: ${shot.text}`, acct: { images: 1 } };
  }
}

/** A settled row's result as the tool result it was; null when it is not one. */
/** The Later a shell row's stored result holds, or null. */
function laterOf(json: string | null): Later | null {
  try {
    const l = (JSON.parse(json ?? "null") as { later?: Partial<Later> } | null)?.later;
    if (typeof l?.command !== "string" || typeof l.cwd !== "string" || typeof l.limitSec !== "number") return null;
    const orNull = (v: unknown): v is string | null => v === null || typeof v === "string";
    const tree = typeof l.pod === "string" && orNull(l.baseCommit) && orNull(l.restoredAt) ? { pod: l.pod, baseCommit: l.baseCommit, restoredAt: l.restoredAt } : {};
    return { cwd: l.cwd, command: l.command, limitSec: l.limitSec, ...(l.stdin === true && { stdin: true as const }), ...tree, ...(typeof l.notRun === "string" && { notRun: l.notRun }) };
  } catch {
    return null;
  }
}

/** A row its claim just handed to the session (WorkspaceSession.call). */
export type ClaimedRow = { runId: number | null; startedAt: string; workspaceState: string | null };

function storedResult(json: string | null): WorkspaceToolResult | null {
  try {
    const r = JSON.parse(json ?? "null") as Partial<WorkspaceToolResult> | null;
    if (typeof r?.text !== "string") return null;
    return { text: r.text, ...(r.isError ? { isError: true } : {}), ...(Array.isArray(r.images) ? { images: r.images } : {}) };
  } catch {
    return null;
  }
}

/**
 * `text` with `from` replaced by `to`: every occurrence with `all`, else exactly one. A file with CRLF line ends also
 * matches `from` written with LF. Returns why when it refuses.
 */
export function replaceText(text: string, from: string, to: string, all: boolean): { text: string; count: number } | string {
  let parts = text.split(from);
  if (parts.length === 1 && text.includes("\r\n") && from.includes("\n") && !from.includes("\r")) {
    const crlf = (s: string) => s.replace(/\r?\n/g, "\r\n");
    parts = text.split(crlf(from));
    to = crlf(to);
  }
  const count = parts.length - 1;
  if (count === 0) return "old_string is not found";
  if (count > 1 && !all) return `old_string is found ${count} times; give more context to pick one, or set replace_all`;
  return { text: parts.join(to), count };
}
