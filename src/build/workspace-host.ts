// The workspace tool host (setting workspace_tool_host `pool`): serves the tool calls of leased model calls' workspaces in a
// long-lived process, a worker of the runner's pool (src/runner/worker-main.ts; the runner keeps one running while the setting
// is `pool` and never serves them itself), so the job waiting for a model call need not run while the call does. Each workspace has one serve lease (workspaces.served_by, served_until), taken
// and renewed by compare-and-set; its holder claims and runs every tool call of the workspace whichever job made the model call,
// one WorkspaceSession per workspace as a job keeps one (src/build/workspace-relay.ts WorkspaceRows). A lease that ran out, or
// whose holder process on this machine has exited, is taken over: the new holder re-attaches the shells the old one started
// and fails its other running calls, as a job's restart does. A holder renews every RENEW_MS and gives a lease up once no model
// call bound to the workspace is queued or leased and nothing runs for IDLE_RELEASE_MS. With the setting `job` no host takes a
// new lease; leases held go on until idle, and a job's own WorkspaceServer serves nothing of a workspace a host holds.
import { allocation } from "../agents/call.ts";
import { freshConfig, SETTINGS } from "../data/control/index.ts";
import {
  claimHostedCalls, loadHostedCalls, loadHostWork, loadWorkspaces, loadRunningHosted, loadServeLease, releaseServeLeases, renewServeLeases, takeServeLease, type ServeLease, type WorkspaceCallRow,
} from "../data/build/index.ts";
import type { Db } from "../db/index.ts";
import { assertFence } from "../db/fence.ts";
import { scaled } from "../remote/time-scale.ts";
import { outsideJob } from "../runner/job-scope.ts";
import { holderGone, holderId, mayTakeOver } from "./holder.ts";
import { guardedApi, inClusterApi } from "./kube-api.ts";
import { CALL_CHANNEL, WorkspaceRows, type ToolSession } from "./workspace-relay.ts";
import { WorkspaceSession, type WorkspaceToolResult } from "./workspace-tools.ts";

/** How long a serve lease lasts past its last renewal: a dead holder on another machine is taken over after this. */
export const SERVE_TTL_MS = scaled(30_000);
/** How often a holder renews its leases. */
export const RENEW_MS = Math.floor(SERVE_TTL_MS / 3);
/** How long a workspace with no queued or leased model call and nothing running stays held, so a session's next turn finds it. */
export const IDLE_RELEASE_MS = scaled(60_000);
/** The pass behind the wake on Postgres; while not listening the host passes at the model queue's interval. */
const HOST_POLL_MS = scaled(5_000);
const MODE_TTL_MS = 2000;

const iso = (ms: number): string => new Date(ms).toISOString();
const refusal = (why: string): WorkspaceToolResult => ({ text: `refused: ${why}`, isError: true });

export { holderGone, holderId } from "./holder.ts";

const modes = new WeakMap<Db, { at: number; value: Promise<"job" | "pool"> }>();

/** The setting workspace_tool_host, read at most every 2 s per process (as no job's: every job of the process shares it). */
export function toolHostMode(db: Db): Promise<"job" | "pool"> {
  const hit = modes.get(db);
  if (hit && Date.now() - hit.at < MODE_TTL_MS) return hit.value;
  const key = SETTINGS.workspaceToolHost.name;
  const value = outsideJob(() => freshConfig(db, [key])).then((c) => c.workspaceToolHost);
  modes.set(db, { at: Date.now(), value });
  void value.catch(() => { if (modes.get(db)?.value === value) modes.delete(db); });
  return value;
}

/** `left`: rows running under a live process when the lease was taken (a job that served the workspace itself), by holder. */
type Hosted = { rows: WorkspaceRows; calls: Set<number>; idleSince: number | null; passing: Promise<void> | null; again: boolean; left: Map<number, string> };

export type HostOptions = {
  /** This process as a holder (default holderId()). */
  holder?: string;
  /** The session a held workspace's calls run on (default: a WorkspaceSession, or a refusal outside the cluster). */
  sessionOf?: (db: Db, workspaceId: number) => ToolSession;
  /** Whether the host takes new leases now; leases it holds go on either way. */
  accepting: () => boolean | Promise<boolean>;
  /** How long to wait before taking a free workspace (default 0): a host holding more waits, so one holding fewer takes it first. */
  yieldMs?: () => number;
  log?: (line: string) => void;
};

/** One process's host: the workspaces whose serve leases it holds, and the passes that serve them. */
export class WorkspaceHost {
  readonly db: Db;
  readonly holder: string;
  readonly #o: HostOptions;
  readonly #held = new Map<number, Hosted>();
  /** Workspaces another live holder has, and until when (ms): no take is tried before then. */
  readonly #elsewhere = new Map<number, number>();
  /** Takes in flight, so a wake and a pass never take one workspace twice. */
  readonly #taking = new Map<number, Promise<void>>();
  #renewedAt = 0;

  constructor(db: Db, o: HostOptions) {
    this.db = db;
    this.holder = o.holder ?? holderId();
    this.#o = o;
  }

  /** The workspaces held, in id order. */
  get held(): number[] {
    return [...this.#held.keys()].sort((a, b) => a - b);
  }

  /**
   * One pass: renews the leases when due, takes the workspaces that need a host, serves every one held, gives idle ones up. The
   * takes and the workspaces' passes run side by side, so one workspace whose pass waits (a takeover, a slow database read) never
   * holds the others' calls back; each one's failure is logged.
   */
  async tick(nowMs: number = Date.now()): Promise<void> {
    await this.#renew(nowMs);
    const work: Promise<void>[] = [...this.#held.keys()].map(async (id) => await this.pass(id, nowMs).catch((e: unknown) => this.#failed(`workspace ${id}`, e)));
    if (await this.#o.accepting()) {
      const found = await loadHostWork(this.db, this.holder);
      const waited = found.length ? await this.#yield() : 0;
      for (const w of found) work.push(this.#take(w, nowMs + waited).catch((e: unknown) => this.#failed(`workspace ${w.workspaceId}`, e)));
    }
    await Promise.allSettled(work);
  }

  #failed(what: string, e: unknown): void {
    (this.#o.log ?? ((l: string) => console.error(l)))(`workspace host: ${what}: ${(e as Error)?.stack ?? e}`);
  }

  /** A tool call was queued in workspace `id`: serves it when held, else tries to take it. */
  async wake(id: number): Promise<void> {
    if (this.#held.has(id)) return await this.pass(id);
    if ((this.#elsewhere.get(id) ?? 0) > Date.now() || !(await this.#o.accepting())) return;
    await this.#yield();
    if (this.#held.has(id) || (this.#elsewhere.get(id) ?? 0) > Date.now()) return;
    await this.#take({ workspaceId: id, servedBy: null, servedUntil: null }, Date.now());
  }

  /** Serves held workspace `id`: passes never overlap; a pass asked for during one runs after it. */
  async pass(id: number, nowMs?: number): Promise<void> {
    const h = this.#held.get(id);
    if (!h) return;
    if (h.passing) {
      h.again = true;
      return await h.passing;
    }
    h.passing = (async () => {
      try {
        do {
          h.again = false;
          await this.#passOnce(id, h, nowMs ?? Date.now());
          nowMs = undefined;
        } while (h.again && this.#held.get(id) === h);
      } finally {
        h.passing = null;
      }
    })();
    return await h.passing;
  }

  /**
   * Stops hosting (the process is ending) and gives up the leases of the workspaces where nothing runs. One with calls running
   * keeps its lease: a free lease draws a host only with a call queued, so the next holder takes it over (and re-attaches its
   * shell commands) once this process has exited, or its lease has run out.
   */
  async close(): Promise<void> {
    const idle = [...this.#held].filter(([, h]) => !h.rows.running && !h.left.size).map(([id]) => id);
    this.#held.clear();
    await releaseServeLeases(this.db, idle, this.holder);
  }

  /** Waits the yieldMs option's time; returns the ms waited. */
  async #yield(): Promise<number> {
    const ms = this.#o.yieldMs?.() ?? 0;
    if (ms > 0) await new Promise((r) => setTimeout(r, ms));
    return ms;
  }

  async #take(w: ServeLease, nowMs: number): Promise<void> {
    const id = w.workspaceId;
    if (this.#held.has(id)) return;
    const inFlight = this.#taking.get(id);
    if (inFlight) return await inFlight;
    const p = this.#takeOnce(w, nowMs).finally(() => this.#taking.delete(id));
    this.#taking.set(id, p);
    await p;
  }

  async #takeOnce(w: ServeLease, nowMs: number): Promise<void> {
    const id = w.workspaceId;
    let from: string | undefined;
    if (w.servedBy !== null && w.servedBy !== this.holder && w.servedUntil !== null && w.servedUntil >= iso(nowMs)) {
      if (!holderGone(w.servedBy)) {
        this.#elsewhere.set(id, Date.parse(w.servedUntil));
        return;
      }
      from = w.servedBy;
    }
    let taken = await takeServeLease(this.db, id, this.holder, iso(nowMs), iso(nowMs + SERVE_TTL_MS), from);
    if (!taken) {
      const now = await loadServeLease(this.db, id);
      if (now?.servedBy && now.servedBy !== this.holder && holderGone(now.servedBy)) taken = await takeServeLease(this.db, id, this.holder, iso(nowMs), iso(nowMs + SERVE_TTL_MS), now.servedBy);
      else if (now?.servedUntil) this.#elsewhere.set(id, Date.parse(now.servedUntil));
      if (!taken) return;
    }
    this.#elsewhere.delete(id);
    const h: Hosted = { rows: new WorkspaceRows(this.db, id, this.#session(id), this.holder), calls: new Set(), idleSince: null, passing: null, again: false, left: new Map() };
    // The lease's earlier holder lost it (ran out, or its process exited): the rows it ran are taken over. Rows a live process
    // runs (a job serving the workspace when the setting moved to `pool`) settle there, and are taken over once it exits.
    const lost = from ?? (w.servedBy !== null && w.servedBy !== this.holder ? w.servedBy : undefined);
    this.#o.log?.(`workspace host: serves workspace ${id}${w.servedBy && w.servedBy !== this.holder ? ` (taken over from ${w.servedBy})` : ""}`);
    // Held only once the takeover has read the rows left running, so no pass claims a call the takeover would then fail.
    // A takeover that failed gives the lease up, so the next pass takes it over again.
    try {
      const running = await loadRunningHosted(this.db, id);
      for (const r of running) if (!mayTakeOver(r.held_by, { self: this.holder, gone: lost })) h.left.set(r.id, r.held_by!);
      await h.rows.takeOver(running.filter((r) => !h.left.has(r.id)));
    } catch (e) {
      await releaseServeLeases(this.db, [id], this.holder).catch(() => { /* it runs out */ });
      throw e;
    }
    this.#held.set(id, h);
    await this.pass(id, nowMs);
  }

  #session(id: number): ToolSession {
    if (this.#o.sessionOf) return this.#o.sessionOf(this.db, id);
    return hostSessionOf(this.db, id);
  }

  async #passOnce(id: number, h: Hosted, nowMs: number): Promise<void> {
    // The model calls bound to the workspace now, and the end of each one served before: its queued calls are refused and a
    // failed one's shells killed, as a job does when its wait ends (WorkspaceRows.endCall).
    // With them, the workspace's own call (workspaces.remote_call_id): a call the workspace does not name as its own is a read-only
    // sibling's. Read before the claim, so a failed read fails the pass with nothing claimed and the next pass retries.
    const [calls, own] = await this.db.together(() => Promise.all([
      loadHostedCalls(this.db, id, [...h.calls]), loadWorkspaces(this.db, { ids: [id] }).then((w) => w.get(id)?.remote_call_id),
    ]));
    const open = (c: number): boolean => { const s = calls.get(c)?.state; return s === "queued" || s === "leased"; };
    for (const c of [...h.calls]) {
      if (open(c)) continue;
      h.calls.delete(c);
      // The kill of a failed call's shells execs in the pod: it runs in the background, and the calls served after it wait for it.
      await h.rows.endCall(c, { background: true });
    }
    for (const c of calls.keys()) if (open(c)) h.calls.add(c);
    await this.#adoptLeft(id, h);
    const callOfRun = new Map([...calls].flatMap(([c, v]) => (v.runId === null ? [] : [[v.runId, c] as const])));
    await h.rows.serve(async (deadlineAt) => await claimHostedCalls(this.db, id, this.holder, deadlineAt), (run) => callOfRun.get(run),
      (call) => own === null || own === undefined || Number(own) !== call);
    if (h.calls.size || h.rows.running || h.left.size) {
      h.idleSince = null;
      return;
    }
    h.idleSince ??= nowMs;
    if (nowMs - h.idleSince < IDLE_RELEASE_MS) return;
    this.#held.delete(id);
    await releaseServeLeases(this.db, [id], this.holder);
    this.#o.log?.(`workspace host: gave workspace ${id} up (idle)`);
  }

  /** Takes over the rows left to a live process (Hosted.left) once that process has exited; rows that settled meanwhile are dropped. */
  async #adoptLeft(id: number, h: Hosted): Promise<void> {
    // Read on each pass while any are left: only after a switch to `pool`, until the jobs that served the workspace end.
    if (!h.left.size) return;
    const running = new Map((await loadRunningHosted(this.db, id)).map((r) => [r.id, r]));
    const take: WorkspaceCallRow[] = [];
    for (const [rowId, holder] of [...h.left]) {
      const r = running.get(rowId);
      if (!r || r.held_by !== holder) h.left.delete(rowId);
      else if (holderGone(holder)) {
        h.left.delete(rowId);
        take.push(r);
      }
    }
    if (take.length) await h.rows.takeOver(take);
  }

  async #renew(nowMs: number): Promise<void> {
    if (nowMs - this.#renewedAt < RENEW_MS || !this.#held.size) return;
    const ids = [...this.#held.keys()];
    const kept = await renewServeLeases(this.db, ids, this.holder, iso(nowMs + SERVE_TTL_MS));
    this.#renewedAt = nowMs;
    for (const id of ids) {
      if (kept.has(id)) continue;
      // Taken over (this process stalled past its lease) or the workspace ended: calls running here settle their rows; nothing new is claimed.
      this.#held.delete(id);
      this.#o.log?.(`workspace host: lost workspace ${id}'s serve lease`);
    }
  }
}

/** The session a host runs a workspace's calls on: one per held workspace, through the cluster API behind the fence. */
function hostSessionOf(db: Db, id: number): ToolSession {
  const api = inClusterApi();
  return api ? new WorkspaceSession(db, guardedApi(api, () => assertFence(db)), id) : { call: async () => refusal("this runner is not in the cluster, so it cannot reach the workspace") };
}

/**
 * Runs a host in this process until `signal` aborts: a pass on each tool call's wake (CALL_CHANNEL) and every HOST_POLL_MS
 * behind it (the model queue's interval while not listening). It runs as no job's (src/runner/job-scope.ts), so no job's end
 * stops it. Gives its leases up when stopped.
 */
export function startWorkspaceHost(db: Db, signal: AbortSignal, o: HostOptions): WorkspaceHost {
  const host = new WorkspaceHost(db, o);
  const log = o.log ?? ((l: string) => console.error(l));
  outsideJob(() => {
    let wake: (() => void) | null = null;
    const sub = db.listen(CALL_CHANNEL, (p) => {
      if (p === null) wake?.();
      else void host.wake(Number(p)).catch((e: unknown) => log(`workspace host: workspace ${p}: ${(e as Error).message}`));
    });
    signal.addEventListener("abort", () => wake?.(), { once: true });
    void (async () => {
      while (!signal.aborted) {
        try {
          await host.tick();
        } catch (e) {
          log(`workspace host: ${(e as Error).stack ?? e}`);
        }
        const ms = sub?.listening() ? HOST_POLL_MS : allocation.pollMs;
        await new Promise<void>((resolve) => {
          const t = setTimeout(done, ms);
          function done(): void { clearTimeout(t); wake = null; resolve(); }
          wake = done;
        });
      }
      sub?.off();
      await host.close().catch(() => { /* the database is closing: the leases run out */ });
    })();
  });
  return host;
}
