// A task run's own rows, kept for the run: its task (the stop check before every turn and push), its steer record (a review's
// steering before and after each turn), its session's workspace, and the environments its turns' prompts name the toolchains of.
// Each look reads the change counters of their topics (src/data/task RUN_ROW_TOPICS) and, in the same statement, only the rows
// whose topic's counter moved since they were read (readRunRows), so a look costs one statement and reads a row again only after
// a write to its table committed.
//
// A wake of the run (every start of its job: its first, one resumed after a restart, or one woken from a park) looks once more
// widely (`wake`): in the same statement it also reads the item's sessions, the run's passes record, its call with the session it
// continues and the prompt it was queued with, the calls bound to the run's workspace, the environments, the repo and the item,
// and the run's history: the task's runs, the ends of its earlier tries, the ended tasks of the item's live sessions and, for a
// kind with passes, the records of the earlier runs that ended on infrastructure. The resume path takes these instead of a read
// of its own each (src/task/session.ts cutOff, the turn that adopts the call, the item's inputs, the turn's prompt), each once,
// except the call's origin (fixed when the call is queued, so it is served on every read), the environments (kept for every turn,
// read again at a look after a write to their table) and the history: no other process writes a task's runs while one of them
// runs, so the run keeps them for its whole execution and changes them with its own writes (`stopMarked`, `gateRecorded`). The
// ended tasks of a session can change while the run waits for its workspace: another task of the item may end in it. A later read
// of a part taken reads again.
//
// A start that may wait for its workspace (a first start, or one going on from a stop) marks the environments, the repo and the
// item stale (`dropSlow`); the look after the wait (`refresh`) reads those whose counters moved, and the ended tasks of the
// session the run goes on in. The environments, repo and item change seldom: they are kept
// per database handle and run, so the run's next wake in the same process skips reading them again while their counters stand;
// they are dropped when the run ends (`end`), and the oldest are dropped past KEPT_RUNS_MAX runs (a run that parked here may end
// in another process).
import type { Db } from "../db/index.ts";
import type { BoundCall, EnvRecord, WorkspaceRow } from "../data/build/index.ts";
import type { ItemOf, RepoRow } from "../data/mirror/index.ts";
import type { CallOrigin, CallSummary } from "../data/runners/index.ts";
import { readRunRows, type EarlierTask, type EarlierTry, type RunRecords, type RunRowPart } from "../data/task/index.ts";
import type { ItemKey } from "../item/contract.ts";
import type { GateRecord, ItemSession, PassRecord, ReviewSteer, Task, TaskRun, TaskState } from "./contract.ts";

/** The parts kept for a run across its wakes in one process, with the counter each was read at. */
type Kept = { envs?: { seq: number; value: EnvRecord[] }; repo?: { seq: number; name: string; value: RepoRow | null }; item?: { seq: number; key: string; value: ItemOf<"ref"> | null } };

/** The most runs a handle keeps rows for. */
export const KEPT_RUNS_MAX = 256;
/** Per database handle, per run id, oldest first: what the run's wakes keep. */
const keptRuns = new WeakMap<Db, Map<number, Kept>>();
const keptOf = (db: Db, runId: number): Kept => {
  let runs = keptRuns.get(db);
  if (!runs) keptRuns.set(db, (runs = new Map()));
  let k = runs.get(runId);
  if (!k) {
    runs.set(runId, (k = {}));
    for (const id of runs.keys()) {
      if (runs.size <= KEPT_RUNS_MAX) break;
      runs.delete(id);
    }
  }
  return k;
};

/** What a wake read that is served once (its first reader takes it), except the calls' origins (`origin`). */
type Once = {
  sessions?: ItemSession[]; calls: Map<number, CallSummary | null>; origins: Map<number, CallOrigin | null>; bound: Map<number, BoundCall[]>; pass?: PassRecord | null;
  repos: Map<string, RepoRow | null>; items: Map<string, ItemOf<"ref"> | null>; workspaces: Map<number, WorkspaceRow | null>;
};
/** The run's history as its wake read it, changed by the run's own writes since. */
type History = { runs: TaskRun[]; tries: EarlierTry[]; earlier: Map<number, EarlierTask[]>; records: Map<number, RunRecords> | null };
const keyOf = (k: ItemKey): string => `${k.repo}#${k.number}`;

export class RunRows {
  readonly #db: Db;
  readonly taskId: number;
  readonly runId: number | null;
  #task: Task | null | undefined;
  #workspaceId: number | null = null;
  #workspace: WorkspaceRow | null | undefined;
  #steer: ReviewSteer | null | undefined;
  #seqs: Partial<Record<RunRowPart, number>> = {};
  /** The item a wake read, whose repo and item rows `refresh` reads again; null before a wake. */
  #item: ItemKey | null = null;
  /** The environments, repo and item as last read, with their counters. */
  #slow: Kept = {};
  /** After a wait (dropSlow): the repo and item until `refresh` reads them, the environments until any look does. */
  #stale = false;
  #envsStale = false;
  #history: History | null = null;
  #once: Once = { calls: new Map(), origins: new Map(), bound: new Map(), repos: new Map(), items: new Map(), workspaces: new Map() };
  /** The calls the last wake read, not taken by their readers. */
  #woken = new Map<number, CallSummary | null>();
  /** The calls of the run's passes record the last wake read: dropped after a wait (dropSlow), in which they may have ended. */
  #passCalls: readonly number[] = [];

  constructor(db: Db, taskId: number, runId: number | null = null) {
    this.#db = db;
    this.taskId = taskId;
    this.runId = runId;
  }

  /**
   * One look: the counters, and the rows whose counter moved (all of them at the first look, and for a workspace not read yet).
   * After a wake every look reads the environments at their counter too; `slow` also the repo and item.
   */
  async #look(workspaceId: number | null, o: { wake?: { item: ItemKey; callIds: readonly number[]; try?: number; records?: boolean; passCalls?: boolean }; slow?: boolean; earlierOf?: number } = {}): Promise<void> {
    if (workspaceId !== null && workspaceId !== this.#workspaceId) {
      this.#workspaceId = workspaceId;
      this.#workspace = undefined;
      delete this.#seqs.workspace;
    }
    const wake = o.wake;
    if (wake) {
      this.#item = wake.item;
      // What an earlier wake of the run in this process kept, at the counters it was read at.
      if (this.runId !== null) this.#slow = { ...keptOf(this.#db, this.runId), ...this.#slow };
    }
    const item = this.#item;
    const slow = (wake !== undefined || o.slow === true) && item !== null;
    const key = item ? keyOf(item) : "";
    const k = this.#slow;
    const seqs: Partial<Record<RunRowPart, number>> = {
      ...this.#seqs, ...(k.envs && { envs: k.envs.seq }), ...(item && k.repo?.name === item.repo && { repo: k.repo.seq }), ...(k.item?.key === key && { item: k.item.seq }),
    };
    const r = await readRunRows(this.#db, {
      taskId: this.taskId, workspaceId: this.#workspaceId, ...(this.runId !== null && { runId: this.runId }), ...(wake && { wake }), ...(slow && !wake && { slow: item! }),
      ...(item !== null && { envs: true }), ...(o.earlierOf !== undefined && !wake && { earlierOf: o.earlierOf }), kept: seqs,
    });
    if (r.task !== undefined) {
      this.#task = r.task;
      this.#seqs.task = r.seqs.task;
    }
    if (r.workspace !== undefined && this.#workspaceId !== null) {
      this.#workspace = r.workspace;
      this.#seqs.workspace = r.seqs.workspace;
    }
    if (r.steer !== undefined) {
      this.#steer = r.steer;
      this.#seqs.steer = r.seqs.steer;
    }
    if (r.envs !== undefined) k.envs = { seq: r.seqs.envs, value: r.envs };
    if (item !== null) this.#envsStale = false;
    if (slow) this.#stale = false;
    if (slow) {
      if (r.repo !== undefined) k.repo = { seq: r.seqs.repo, name: item!.repo, value: r.repo };
      if (r.item !== undefined) k.item = { seq: r.seqs.item, key, value: r.item };
      this.#once.repos = new Map(k.repo?.name === item!.repo ? [[item!.repo, k.repo.value]] : []);
      this.#once.items = new Map(k.item?.key === key ? [[key, k.item.value]] : []);
    }
    if (this.runId !== null && item !== null) Object.assign(keptOf(this.#db, this.runId), k);
    if (o.earlierOf !== undefined && !wake && r.earlier) this.#history?.earlier.set(o.earlierOf, r.earlier.get(o.earlierOf) ?? []);
    if (!wake) return;
    if (r.runs && r.tries && r.earlier) {
      // The live sessions the wake read have the ended tasks it read, none at all included.
      const earlier = new Map((r.sessions ?? []).filter((x) => x.state === "live").map((x) => [x.id, r.earlier!.get(x.id) ?? []]));
      this.#history = { runs: r.runs, tries: r.tries, earlier, records: r.records ?? null };
    }
    this.#woken = new Map([...wake.callIds, ...(r.passCalls ?? [])].map((id) => [id, r.calls?.get(id) ?? null]));
    this.#passCalls = r.passCalls ?? [];
    this.#once = {
      ...this.#once,
      sessions: r.sessions ?? [], ...(r.pass !== undefined && { pass: r.pass }),
      calls: new Map([...wake.callIds, ...(r.passCalls ?? [])].map((id) => [id, r.calls?.get(id) ?? null])), origins: new Map([...wake.callIds, ...(r.passCalls ?? [])].map((id) => [id, r.origins?.get(id) ?? null])),
      bound: new Map(this.#workspaceId !== null && r.bound ? [[this.#workspaceId, r.bound]] : []),
      workspaces: new Map(this.#workspaceId !== null && this.#workspace !== undefined ? [[this.#workspaceId, this.#workspace]] : []),
    };
  }

  /**
   * The wake's look, before the run goes on from where its job left it: the run's call `callId` and workspace `workspaceId` as they
   * are now, with the parts RunRowsWake names. With `try`, the run's history too (`records`: with the earlier runs' records).
   * `passes`: a kind with passes, whose record's calls the wake reads too, so its passes take back their calls without a read each.
   */
  async wake(o: { item: ItemKey; callId: string | null; workspaceId: string | null; try?: number; records?: boolean; passes?: boolean }): Promise<void> {
    const id = o.callId === null ? NaN : Number(o.callId);
    const ws = o.workspaceId === null ? NaN : Number(o.workspaceId);
    await this.#look(Number.isSafeInteger(ws) ? ws : null, {
      wake: { item: o.item, callIds: Number.isSafeInteger(id) ? [id] : [], ...(o.try !== undefined && { try: o.try, records: o.records === true }), ...(o.passes && { passCalls: true }) },
    });
  }

  /**
   * After a wait (dropSlow): one look that reads the environments, repo and item again where their counters moved, and the ended
   * tasks of session `sessionId`, the one the run goes on in.
   */
  async refresh(sessionId?: number): Promise<void> {
    if (this.#stale) await this.#look(null, { slow: true, ...(sessionId !== undefined && this.#history && { earlierOf: sessionId }) });
  }

  /** The task as it is now; null when it is gone. */
  async task(): Promise<Task | null> {
    await this.#look(null);
    return this.#task ?? null;
  }

  /** The task's state as it is now; null when it is gone. */
  async taskState(): Promise<TaskState | null> {
    return (await this.task())?.state ?? null;
  }

  /** Workspace `id` as it is now (the run's workspace from now on); null when it is gone. */
  async workspace(id: number): Promise<WorkspaceRow | null> {
    await this.#look(id);
    return this.#workspace ?? null;
  }

  /**
   * The run's steer record as it is now (one look). Never the record of an earlier look: sibling passes share these rows, and the
   * stop check of a turn is followed by placing inputs and routing, so a look made for one reader may be older than a write the
   * next reader must see.
   */
  async steerRecord(): Promise<ReviewSteer | null> {
    if (this.runId === null) throw new Error(`task ${this.taskId}: the run's rows are kept without its run`);
    await this.#look(null);
    return this.#steer ?? null;
  }

  /** The item's sessions the wake read; undefined once taken, or with no wake. */
  sessions(): ItemSession[] | undefined {
    const s = this.#once.sessions;
    delete this.#once.sessions;
    return s;
  }

  /** The run's passes record the wake read (null: none); undefined once taken, or with no wake. */
  passRecord(): PassRecord | null | undefined {
    const p = this.#once.pass;
    delete this.#once.pass;
    return p;
  }

  /** Call `id` as the wake read it (null: gone); undefined once taken, or when the wake did not read it. */
  call(id: number): CallSummary | null | undefined {
    return take(this.#once.calls, id);
  }

  /** Call `id` as the last wake read it (null: gone), whether or not a reader took it; undefined when the wake did not read it. */
  wokenCall(id: number): CallSummary | null | undefined {
    return this.#woken.get(id);
  }

  /**
   * The session call `id` continues and the prompt it was queued with, as the wake read them (null: gone); undefined when the wake
   * did not read it. Not taken: both are fixed when the call is queued.
   */
  origin(id: number): CallOrigin | null | undefined {
    return this.#once.origins.get(id);
  }

  /** The queued or leased calls bound to workspace `id`, as the wake read them; undefined as for `call`. */
  bound(id: number): BoundCall[] | undefined {
    return take(this.#once.bound, id);
  }

  /** Workspace `id`'s row as the wake read it (null: gone); undefined as for `call`. */
  wokenWorkspace(id: number): WorkspaceRow | null | undefined {
    return take(this.#once.workspaces, id);
  }

  /**
   * The environments' rows (without their tasks) as the last look read or kept them; undefined with no wake, or while stale
   * (dropSlow) until a look reads them again.
   */
  envs(): EnvRecord[] | undefined {
    return this.#envsStale ? undefined : this.#slow.envs?.value;
  }

  /** Repo `name`'s row as the wake or `refresh` read or kept it (null: none); undefined once taken, with no wake, or for another repo. */
  repo(name: string): RepoRow | null | undefined {
    return take(this.#once.repos, name);
  }

  /** Item `key`'s `ref` row as the wake or `refresh` read or kept it (null: not mirrored); undefined as for `repo`, or for another item. */
  item(key: ItemKey): ItemOf<"ref"> | null | undefined {
    return take(this.#once.items, keyOf(key));
  }

  /** The run waits for its workspace: the environments, repo and item the wake read are read again after the wait (`refresh`). */
  dropSlow(): void {
    if (this.#item === null) return;
    this.#stale = true;
    this.#envsStale = true;
    this.#once.repos.clear();
    this.#once.items.clear();
    for (const id of this.#passCalls) {
      this.#woken.delete(id);
      this.#once.calls.delete(id);
    }
  }

  /** The task's runs, oldest first, as the wake read them and the run changed them since; undefined with no history read. */
  runs(): readonly TaskRun[] | undefined {
    return this.#history?.runs;
  }

  /** The ends of the task's tries before the run's (earlierTries); undefined as for `runs`. */
  tries(): readonly EarlierTry[] | undefined {
    return this.#history?.tries;
  }

  /**
   * The ended tasks other than this one of session `id` (earlierTasks), as the wake read them for a session live then, or the
   * look after the wait (`refresh`) for the session it named; undefined otherwise.
   */
  earlierTasks(id: number): readonly EarlierTask[] | undefined {
    return this.#history?.earlier.get(id);
  }

  /** The records of earlier run `id` (null: it did not end on infrastructure); undefined when the wake did not read them. */
  records(id: number): RunRecords | null | undefined {
    const r = this.#history?.records;
    return r ? r.get(id) ?? null : undefined;
  }

  /** The run marked stop run `id` as gone on from or not (markStop). */
  stopMarked(id: number, wentOn: boolean): void {
    this.#changeRun(id, (r) => (r.end?.end === "stopped" ? { ...r, end: { ...r.end, wentOn } } : r));
  }

  /** The run added a gate record to run `id` (addGateRecord, which keeps one record per turn and commit). */
  gateRecorded(id: number, g: GateRecord): void {
    this.#changeRun(id, (r) => (g.commit !== undefined && r.gate.some((x) => x.turn === g.turn && x.commit === g.commit) ? r : { ...r, gate: [...r.gate, g] }));
  }

  #changeRun(id: number, f: (r: TaskRun) => TaskRun): void {
    const h = this.#history;
    if (h) h.runs = h.runs.map((r) => (r.id === id ? f(r) : r));
  }

  /** The run ended: what its wakes kept is dropped. */
  end(): void {
    if (this.runId !== null) keptRuns.get(this.#db)?.delete(this.runId);
  }
}

function take<K, V>(m: Map<K, V>, k: K): V | undefined {
  if (!m.has(k)) return undefined;
  const v = m.get(k);
  m.delete(k);
  return v;
}
