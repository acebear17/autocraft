// Enqueue and withdraw calls (package runners-a).
import type { Expression, SqlBool } from "kysely";
import type { Db } from "../../db/index.ts";
import { queryDb } from "../../db/query-db.ts";
import { atomically } from "../../db/rows.ts";
import { batches, greatest, inList, least, schemaEb, tupleIn, valuesTable, ref, type Eb } from "../../db/kx.ts";
import { approvedLaneJob, openRunCall, resumingJobs } from "../jobs/fragments.ts";
import { loadJobs, wakeJobs, wakeKey } from "../jobs/index.ts";
import { adoptableCall } from "./fragments.ts";
import { finishCalls } from "./calls-unlease.ts";
import { DECLARED_CALLS_MAX, ITEM_WITHDRAWN_PREFIX, callDomain, callsWrite, dropQueueCache, jobCallsDomain, laneOfPrompt, queuedMsAfter } from "./calls-shared.ts";
import { itemsGoneExpr } from "./cross.ts";
import { reuseKey } from "../../remote/reuse-key.ts";
import type { NewCall } from "./types.ts";
import { DEFAULT_BAND } from "../../rank/level.ts";
import { LEVELS } from "../../priority/score.ts";
import { TERMINAL_STATES } from "../../item/contract.ts";
import { scoped } from "../../runner/job-scope.ts";

/** Why a resumed job's earlier call is withdrawn: the resumed run asked the same prompt about its items with other input. */
export const RESUME_REPLACED = "replaced by the resumed run's call";

/**
 * The running job's adoptions (src/runner/job-scope.ts): `adopted`, the calls it queued or adopted (a resumed run adopts each
 * earlier call once); `earlier`, of those, the earlier runs' calls it adopted (they belong to the run now, so a later call of it
 * does not withdraw them); `turn`, one adoption at a time, so two equal calls of one job made side by side do not adopt the same
 * earlier call. An addition made inside a write that rolls back is undone (`adopt`).
 */
const adoptions = scoped(() => ({ adopted: new Set<number>(), earlier: new Set<number>(), turn: Promise.resolve() as Promise<unknown> }));

const parentOf = (c: NewCall) => (eb: Eb) => (c.parentId === undefined ? eb("parent_id", "is", null) : eb("parent_id", "=", c.parentId));

/**
 * In a resumed job: adopts a call of the job's earlier runs with the same prompt, version, reuse key (src/remote/reuse-key.ts) and parent that is
 * still open or answered and unread, and returns its id. When there is none, the earlier runs' open calls with the same prompt and parent whose
 * items are all among its own (or that name no item, like it) asked about input this call replaces (a job's item list grows between runs): the
 * queued ones are withdrawn; leased ones run on, since a later call of the run may still adopt them. Earlier calls that name other items too end
 * with the job. At most 4 statements per call.
 */
function adoptEarlier(db: Db, jobId: number, startedMs: number, c: NewCall, hash: string, now: number): Promise<number | null> {
  const q = queryDb(db);
  const a = adoptions();
  const turn = a.turn.then(async (): Promise<number | null> => {
    const taken = [...a.adopted];
    const earlier = await q.get(q.k.selectFrom("main.remote_calls").select("id").where("job_id", "=", jobId).where("since", "<", startedMs).where("prompt_id", "=", c.promptId)
      .where("prompt_version", "=", c.promptVersion).where("bundle_hash", "=", hash).where(parentOf(c)).where((eb) => adoptableCall(eb))
      .$if(taken.length > 0, (b) => b.where(inList(db, "id", taken, "bigint", true))).orderBy("id").limit(1));
    if (earlier && await takeEarlier(db, Number(earlier.id), now)) return Number(earlier.id);
    const refs = c.items.map((i) => [i.repo, i.number] as const), kept = [...a.earlier];
    const stale = await q.all(q.k.selectFrom("main.remote_calls").select("id").where("job_id", "=", jobId).where("since", "<", startedMs).where("prompt_id", "=", c.promptId)
      .where((eb) => {
        const items = () => schemaEb(eb).selectFrom("main.remote_call_items as ri").select(eb.lit(1).as("one")).where("ri.call_id", "=", ref<number>("remote_calls.id"));
        return refs.length
          ? eb.and([eb.exists(items()), eb.not(eb.exists(items().where(eb.not(tupleIn(db, ["ri.repo", "ri.number"], refs, ["text", "bigint"])))))])
          : eb("items", "=", "[]");
      })
      .where(parentOf(c)).where("state", "=", "queued").$if(kept.length > 0, (b) => b.where(inList(db, "id", kept, "bigint", true))));
    if (stale.length) await withdrawCalls(db, stale.map((r) => ({ id: Number(r.id), reason: RESUME_REPLACED })), { states: ["queued"], now });
    return null;
  });
  a.turn = turn.catch(() => undefined);
  return turn;
}

/**
 * Takes an earlier run's call for the run now: it is fresh again for claims (its caller is back), and a queued call's wait starts
 * again (the time it waited before the stop counts toward its wait limits, the restart's does not). False when the call is no
 * longer open or answered and unread. 1 statement, pipelined: on Postgres its BEGIN and lock go out with it, then its COMMIT.
 */
async function takeEarlier(db: Db, id: number, now: number): Promise<boolean> {
  return (await takeEarlierAll(db, [id], now)).has(id);
}

/** takeEarlier for calls `ids` in one statement; the ids it took. */
async function takeEarlierAll(db: Db, ids: readonly number[], now: number): Promise<Set<number>> {
  if (!ids.length) return new Set();
  const q = queryDb(db);
  const rows = await callsWrite(db, ids.map(callDomain), async () => await q.all(q.k.updateTable("main.remote_calls").set((eb) => {
    const w = schemaEb(eb) as any;
    return {
      queued_ms: w("queued_ms", "+", w.case().when(w.and([w("state", "=", "queued"), w("queued_since", "is not", null)])).then(greatest(db, [w.lit(0), w(least(db, [w.ref("seen_at"), w.val(now)]), "-", w.ref("queued_since"))])).else(w.lit(0)).end()),
      queued_since: w.case().when(w("state", "=", "queued")).then(now).else(w.ref("queued_since")).end(), seen_at: now,
    } as any;
  }).where(inList(db, "id", [...ids], "bigint")).where((eb) => adoptableCall(eb)).returning("id")), { pipeline: true });
  const taken = new Set(rows.map((r) => Number(r.id)));
  if (!taken.size) return taken;
  const a = adoptions();
  for (const id of taken) {
    adopt(db, a.adopted, id);
    adopt(db, a.earlier, id);
  }
  dropQueueCache(db);
  return taken;
}

/**
 * Adds call `id` to one of the job's adoption sets. Inside a caller's write the addition is undone if that write rolls back,
 * so a write that runs again (after a deadlock or a restart) finds the call to adopt again instead of skipping it.
 */
function adopt(db: Db, set: Set<number>, id: number): void {
  if (set.has(id)) return;
  set.add(id);
  db.afterRollback(() => set.delete(id));
}

/**
 * A resumed run takes call `id` that its run made before the restart, by id: a task's try knows the call it waits for even when
 * the turn it would ask again differs (a follow-up after a gate refusal). False when the call is no longer open or answered and
 * unread; the caller asks again.
 */
export async function adoptCall(db: Db, id: number, now: number = Date.now()): Promise<boolean> {
  const a = adoptions();
  const turn = a.turn.then(() => takeEarlier(db, id, now));
  a.turn = turn.catch(() => undefined);
  return await turn;
}

/** adoptCall for calls `ids` together (the open calls of a resumed run's passes), in one statement; the ids it took. */
export async function adoptCalls(db: Db, ids: readonly number[], now: number = Date.now()): Promise<Set<number>> {
  const a = adoptions();
  const turn = a.turn.then(() => takeEarlierAll(db, [...new Set(ids)], now));
  a.turn = turn.catch(() => undefined);
  return await turn;
}

/**
 * Queues calls: one read wave (the jobs, parent rows, item authors), then one write with a multi-row insert of `remote_calls` and `remote_call_items`.
 * A resumed job adopts an equal earlier call instead of inserting. Returns the call ids in the order given.
 */
export async function enqueueCalls(db: Db, calls: NewCall[], now: number = Date.now()): Promise<number[]> {
  if (!calls.length) return [];
  const q = queryDb(db);
  const jobIds = [...new Set(calls.flatMap((c) => (c.job.jobId === null ? [] : [c.job.jobId])))];
  const parentIds = [...new Set(calls.flatMap((c) => (c.parentId === undefined ? [] : [c.parentId])))];
  const [jobs, parents] = await db.together(async () => await Promise.all([
    jobIds.length ? loadJobs(db, jobIds) : Promise.resolve(new Map<number, { resumes: number; started_at: string | null }>()),
    parentIds.length ? q.all(q.k.selectFrom("main.remote_calls").select(["id", "user_login", "for_login", "bound_slot", "lane", "restricted"]).where(inList(db, "id", parentIds, "bigint"))) : Promise.resolve([]),
  ]));
  const parentRow = new Map(parents.map((r) => [Number(r.id), r]));
  const ids: (number | null)[] = [];
  const fresh: { c: NewCall; at: number; hash: string }[] = [];
  for (const c of calls) {
    const job = c.job.jobId === null ? undefined : jobs.get(c.job.jobId);
    const hash = reuseKey(c.bundle, c.items);
    const adoptedId = job && Number(job.resumes) > 0 && job.started_at ? await adoptEarlier(db, c.job.jobId!, Date.parse(job.started_at), c, hash, now) : null;
    ids.push(adoptedId);
    if (adoptedId === null) fresh.push({ c, at: ids.length - 1, hash });
  }
  if (fresh.length) {
    const inserted = await callsWrite(db, [...new Set(fresh.map(({ c }) => jobCallsDomain(c.job.jobId)))], async () => {
      const rows = fresh.map(({ c, hash }) => callRow(c, c.parentId === undefined ? undefined : parentRow.get(c.parentId), hash, now));
      const inserted: number[] = [];
      for (const b of batches(rows)) for (const r of await q.all(q.k.insertInto("main.remote_calls").values(b).returning("id"))) inserted.push(Number(r.id));
      const items = fresh.flatMap(({ c }, i) => c.items.map((it, pos) => ({ call_id: inserted[i]!, pos, repo: it.repo, number: it.number })));
      for (const b of batches(items)) await q.run(q.k.insertInto("main.remote_call_items").values(b));
      return inserted;
    });
    fresh.forEach(({ c, at }, i) => { ids[at] = inserted[i]!; if (c.job.jobId !== null) adopt(db, adoptions().adopted, inserted[i]!); });
    dropQueueCache(db);
  }
  return ids as number[];
}

type ParentRow = { user_login: string | null; for_login: string | null; bound_slot: number | string; lane: string | null; restricted: number | string };

/** The remote_calls row of new call `c`, a follow-up of `parent` (its row; undefined for a fresh call, or a parent that is gone). Pure. */
function callRow(c: NewCall, parent: ParentRow | undefined, hash: string, now: number) {
  const forLogin = c.forLogin ?? parent?.for_login ?? null;
  const boundSlot = forLogin !== null && (c.forLogin !== undefined ? c.boundSlot === true : Number(parent?.bound_slot) === 1);
  const lane = c.lane ?? (parent ? parent.lane : laneOfPrompt(c.promptId));
  // Only a bound call is a restricted review's; a follow-up keeps its parent's mark.
  const restricted = forLogin !== null && (c.restricted ?? (parent ? Number(parent.restricted) === 1 : false));
  return {
    job_id: c.job.jobId, step: c.job.step, stage: c.job.stage, prompt_id: c.promptId, prompt_version: c.promptVersion, tier: c.tier, effort: c.effort, asked_model: c.askedModel,
    bundle: JSON.stringify(c.bundle), bundle_hash: hash, state: "queued" as const, items: JSON.stringify(c.items), repo: c.job.repo, class: c.job.cls, level: c.level,
    since: now, seen_at: now, queued_since: now, max_attempts: Math.max(1, c.maxAttempts), timeout_ms: (c.bundle.capSeconds ?? c.bundle.timeoutSeconds) * 1000, parent_id: c.parentId ?? null,
    sticky_login: parent?.user_login ?? null, reference_repo: c.referenceRepo ?? null, for_login: forLogin, bound_slot: boundSlot ? 1 : 0, lane,
    fallback_login: forLogin === null ? c.fallbackLogin ?? null : null, workspace_id: c.workspaceId ?? null, item_session: c.bundle.itemSession ? 1 : 0, restricted: restricted ? 1 : 0,
    repos: c.repos === undefined ? null : JSON.stringify([...new Set(c.repos)].sort()),
  };
}

/** The Postgres types of callRow's columns, for a values table of its rows. */
const CALL_ROW_TYPES = {
  job_id: "bigint", step: "text", stage: "bigint", prompt_id: "text", prompt_version: "text", tier: "text", effort: "text", asked_model: "text", bundle: "text", bundle_hash: "text", state: "text",
  items: "text", repo: "text", class: "bigint", level: "bigint", since: "bigint", seen_at: "bigint", queued_since: "bigint", max_attempts: "bigint", timeout_ms: "bigint", parent_id: "bigint",
  sticky_login: "text", reference_repo: "text", for_login: "text", bound_slot: "bigint", lane: "text", fallback_login: "text", workspace_id: "bigint", item_session: "bigint", restricted: "bigint",
  repos: "text",
} as const;
/** callRow's columns that a follow-up takes from its parent's row when the call does not give them. */
const PARENT_COLS = ["sticky_login", "lane", "restricted"] as const;

/** Why enqueueBoundCall queued nothing: the run's task no longer runs (or the run ended), the workspace is not live, or another call holds it. */
export type BoundCallRefusal = { why: "stopped" } | { why: "not-live" } | { why: "in-use"; other: number; state: string };

/**
 * Queues `c`, a call a Task Runner login is bound to (`forLogin`), for the session in its workspace (`c.workspaceId`), binds the
 * workspace to it (remote_call_id) and notes it as the latest call of live task run `runId` (call_id; first_call_id when unset),
 * in one write under `locks` that queues nothing while the run's task does not run or the run ended, while the workspace is not
 * live, or while another call bound to the workspace is queued or leased and is not the call's parent (bindWorkspaceCall's rule
 * for a call that holds its workspace alone). On Postgres one statement (a data-modifying WITH), sent with the write's BEGIN and
 * COMMIT; SQLite runs the same steps in one transaction. Unlike enqueueCalls it adopts no earlier call of a resumed job: the run
 * holds its call from the statement that queued it, and a resumed run takes it back from there. The call's claim level is read in
 * the same statement from its first item (claimLevelExpr), so a weight set a moment before counts.
 */
export async function enqueueBoundCall(db: Db, c: Omit<NewCall, "level">, o: { runId: number; locks: readonly string[]; liveStates: readonly string[] }, now: number = Date.now()): Promise<{ id: number } | { refused: BoundCallRefusal }> {
  const workspaceId = c.workspaceId;
  if (c.forLogin === undefined || workspaceId === undefined) throw new Error("enqueueBoundCall: the call needs forLogin and workspaceId");
  const q = queryDb(db);
  const k = q.k as any;
  const row = callRow({ ...c, level: DEFAULT_BAND }, undefined, reuseKey(c.bundle, c.items), now);
  const level = (eb: Eb) => claimLevelExpr(eb, c.items[0]);
  const parentId = c.parentId;
  // The checks, each a column of one row: the run's task's state, whether the workspace is live, and the first other call bound to it.
  const other = () => k.selectFrom("main.remote_calls as o").where((eb: Eb) => eb.or([eb("o.workspace_id", "=", workspaceId), eb("o.id", "in", k.selectFrom("main.workspaces as w0").select("w0.remote_call_id").where("w0.id", "=", workspaceId))]))
    .where("o.state", "in", ["queued", "leased"]).$if(parentId !== undefined, (b: any) => b.where("o.id", "!=", parentId)).orderBy("o.id").limit(1);
  const checks = (kk: any) => kk.selectNoFrom((eb: Eb) => [
    // On Postgres the task's row is read under a share lock: a cancel that updates it waits for this write, then finds its call
    // bound (stopTasks), and a cancel that committed first is the state read here.
    kk.selectFrom("main.task_runs as r").innerJoin("main.tasks as t", "t.id", "r.task_id").select("t.state").where("r.id", "=", o.runId).where("r.ended_at", "is", null)
      .$if(db.dialect === "postgres", (b: any) => b.forShare("t")).as("task_state"),
    eb.exists(kk.selectFrom("main.workspaces as w").select("w.id").where("w.id", "=", workspaceId).where("w.state", "in", [...o.liveStates])).as("live"),
    other().select("o.id").as("other_id"), other().select("o.state").as("other_state"),
  ]);
  const refusal = (r: { task_state: string | null; live: unknown; other_id: unknown; other_state: string | null }): BoundCallRefusal | null =>
    r.task_state !== "running" ? { why: "stopped" } : !r.live || r.live === "0" || r.live === "f" ? { why: "not-live" } : r.other_id != null ? { why: "in-use", other: Number(r.other_id), state: String(r.other_state) } : null;
  const iso = new Date(now).toISOString();
  if (db.dialect === "postgres") {
    const v = valuesTable(db, [row], CALL_ROW_TYPES, "v");
    const x = valuesTable(db, c.items.map((it, pos) => ({ pos, repo: it.repo, number: it.number })), { pos: "bigint", repo: "text", number: "bigint" }, "x");
    const cols = Object.keys(CALL_ROW_TYPES) as (keyof typeof CALL_ROW_TYPES)[];
    const given = { sticky_login: false, lane: c.lane !== undefined, restricted: c.restricted !== undefined };
    let stmt = k.with("chk", checks);
    if (parentId !== undefined) stmt = stmt.with("p", (kk: any) => kk.selectFrom("main.remote_calls").select(["id", "user_login", "lane", "restricted"]).where("id", "=", parentId));
    // A follow-up takes the columns it does not give from its parent's row, as callRow does; a parent that is gone gives none.
    const pick = (eb: Eb, col: (typeof cols)[number]): any => {
      if (col === "level") return level(eb);
      if (parentId === undefined || !(PARENT_COLS as readonly string[]).includes(col) || given[col as (typeof PARENT_COLS)[number]]) return eb.ref(`v.${col}`);
      if (col === "sticky_login") return eb.ref("p.user_login");
      if (col === "lane") return eb.case().when("p.id", "is", null).then(eb.ref("v.lane")).else(eb.ref("p.lane")).end();
      return eb.fn.coalesce("p.restricted", eb.lit(0));
    };
    stmt = stmt
      .with("ins", (kk: any) => kk.insertInto("main.remote_calls").columns(cols).expression(
        kk.selectFrom(v).innerJoin("chk", (j: any) => j.onTrue()).$if(parentId !== undefined, (b: any) => b.leftJoin("p", (j: any) => j.onTrue()))
          .select((eb: Eb) => cols.map((col) => pick(eb, col).as(col)))
          .where("chk.task_state", "=", "running").where("chk.live", "=", true).where("chk.other_id", "is", null),
      ).returning("id"))
      .with("it", (kk: any) => kk.insertInto("main.remote_call_items").columns(["call_id", "pos", "repo", "number"]).expression(kk.selectFrom("ins").innerJoin(x, (j: any) => j.onTrue()).select(["ins.id", "x.pos", "x.repo", "x.number"])))
      .with("b", (kk: any) => kk.updateTable("main.workspaces").from("ins").set((eb: Eb) => ({ remote_call_id: eb.ref("ins.id"), updated_at: iso })).where("main.workspaces.id", "=", workspaceId))
      .with("n", (kk: any) => kk.updateTable("main.task_runs").from("ins").set((eb: Eb) => ({ call_id: eb.cast("ins.id", "text"), first_call_id: eb.fn.coalesce("first_call_id", eb.cast("ins.id", "text")) })).where("main.task_runs.id", "=", o.runId).where("main.task_runs.ended_at", "is", null))
      .selectFrom("chk").select((eb: Eb) => [k.selectFrom("ins").select("ins.id").as("id"), "chk.task_state", "chk.live", "chk.other_id", "chk.other_state"]);
    const [r] = await q.batch([stmt], { locks: o.locks });
    const got = r!.rows[0] as { id: unknown; task_state: string | null; live: unknown; other_id: unknown; other_state: string | null };
    if (got.id == null) return { refused: refusal(got) ?? { why: "stopped" } };
    return { id: queued(db, c, Number(got.id)) };
  }
  // SQLite: the same steps in one transaction; a refusal writes nothing.
  const out = await callsWrite(db, [...o.locks], async () => {
    const [chk, parent] = await Promise.all([q.get(checks(q.k)), parentId === undefined ? undefined : q.get(q.k.selectFrom("main.remote_calls").select(["user_login", "for_login", "bound_slot", "lane", "restricted"]).where("id", "=", parentId))]);
    const refused = refusal(chk as any);
    if (refused) return { refused };
    const [ins] = await q.all(q.k.insertInto("main.remote_calls").values({ ...callRow({ ...c, level: DEFAULT_BAND }, parent as ParentRow | undefined, row.bundle_hash, now), level: (eb: Eb) => claimLevelExpr(eb, c.items[0]) } as any).returning("id"));
    const id = Number(ins!.id);
    if (c.items.length) await q.run(q.k.insertInto("main.remote_call_items").values(c.items.map((it, pos) => ({ call_id: id, pos, repo: it.repo, number: it.number }))));
    await q.run(q.k.updateTable("main.workspaces").set({ remote_call_id: id, updated_at: iso }).where("id", "=", workspaceId));
    await q.run(q.k.updateTable("main.task_runs").set((eb) => ({ call_id: String(id), first_call_id: eb.fn.coalesce("first_call_id", eb.val(String(id))) })).where("id", "=", o.runId).where("ended_at", "is", null));
    return { id };
  });
  return "refused" in out ? out : { id: queued(db, c, out.id) };
}

/**
 * The claim level of a call about `item` (src/remote/level.ts claimLevels), as an expression: started work (an item with a goal,
 * not merged or closed) by its weight above every band; else the priority band of its stored rank, DEFAULT_BAND unrated.
 */
function claimLevelExpr(eb: Eb, item: { repo: string; number: number } | undefined): any {
  if (!item) return eb.val(DEFAULT_BAND);
  const w = schemaEb(eb) as any;
  const started = w.selectFrom("main.item_state as ls").select((e: any) => e(e.lit(LEVELS.length - 1), "+", e.cast("ls.weight", "bigint")).as("l"))
    .where("ls.repo", "=", item.repo).where("ls.number", "=", item.number).where("ls.goal", "is not", null).where("ls.state", "not in", [...TERMINAL_STATES]);
  const band = w.selectFrom("main.item_rank as lr").select((e: any) => e(e.cast("lr.score", "bigint"), "/", e.lit(10000)).as("b")).where("lr.repo", "=", item.repo).where("lr.number", "=", item.number);
  return w.fn.coalesce(started, band, w.val(DEFAULT_BAND));
}

/** After a call was queued: its job adopted it, and the queue's cache is dropped. Returns `id`. */
function queued(db: Db, c: Pick<NewCall, "job">, id: number): number {
  if (c.job.jobId !== null) adopt(db, adoptions().adopted, id);
  dropQueueCache(db);
  return id;
}

/** One-call wrapper over `enqueueCalls`. */
export async function enqueueCall(db: Db, call: NewCall, now?: number): Promise<number> {
  return (await enqueueCalls(db, [call], now))[0]!;
}

/**
 * Ends the calls `where` selects as failed with `reason` and finishes their runs, in one transaction. Returns the ids ended. Outside a
 * transaction the calls are read first and none selected is no write. With `declare` (a `where` that reads only the calls' own
 * rows and items, and the items' merged or closed state) the write runs under the domains of the calls read and ends those of
 * them that `where` still selects.
 */
async function withdrawWhere(db: Db, reason: string, now: number, where: (eb: Eb) => Expression<SqlBool>, o: { declare?: boolean } = {}): Promise<number[]> {
  const q = queryDb(db);
  let ids: number[] | null = null;
  if (!db.inTransaction("write")) {
    ids = (await q.all(q.k.selectFrom("main.remote_calls").select("id").where((eb) => where(eb)))).map((r) => Number(r.id));
    if (!ids.length) return [];
    if (!o.declare || ids.length > DECLARED_CALLS_MAX) ids = null;
  }
  const ended = await callsWrite(db, (ids ?? []).map(callDomain), async () => {
    const rows = await q.all(q.k.updateTable("main.remote_calls").set((eb) => ({ state: "failed", error: reason, ended_at: now, queued_ms: queuedMsAfter(db, eb, now), queued_since: null }) as any)
      .where((eb) => where(eb)).$if(ids !== null, (b) => b.where(inList(db, "id", ids!, "bigint"))).returning(["id", "run_id"]));
    await finishCalls(db, rows.filter((r) => r.run_id !== null).map((r) => ({ id: r.run_id!, state: "failed" as const, error: reason, summary: "withdrawn" })));
    await wakeCallJobs(db, rows.map((r) => Number(r.id)));
    return rows;
  });
  if (ended.length) dropQueueCache(db);
  return ended.map((r) => Number(r.id));
}

/** Withdraws calls in the given states with a per-row reason and finishes their runs in the same transaction. Returns the ids withdrawn. */
export async function withdrawCalls(db: Db, rows: { id: number; reason: string }[], opts: { states?: string[]; now?: number } = {}): Promise<number[]> {
  if (!rows.length) return [];
  const now = opts.now ?? Date.now(), states = opts.states ?? ["queued", "leased"];
  const q = queryDb(db);
  const reasons = new Map(rows.map((r) => [r.id, r.reason]));
  const ended = await callsWrite(db, reasons.size <= DECLARED_CALLS_MAX ? [...reasons.keys()].map(callDomain) : [], async () => {
    const out: { id: number; run_id: number | null }[] = [];
    for (const chunk of batches(rows.map((r) => ({ id: r.id, reason: r.reason })))) {
      const v = valuesTable(db, chunk, { id: "bigint", reason: "text" }, "v");
      const got = await q.all((q.k.updateTable("main.remote_calls") as any).from(v)
        .set((eb: Eb) => ({ state: "failed", error: eb.ref("v.reason"), ended_at: now, queued_ms: queuedMsAfter(db, eb, now), queued_since: null }))
        .where((eb: Eb) => eb.and([eb("remote_calls.id", "=", eb.ref("v.id")), eb("remote_calls.state", "in", states)])).returning(["remote_calls.id as id", "remote_calls.run_id as run_id"]));
      out.push(...got.map((r: any) => ({ id: Number(r.id), run_id: r.run_id as number | null })));
    }
    await finishCalls(db, out.filter((r) => r.run_id !== null).map((r) => ({ id: r.run_id!, state: "failed" as const, error: reasons.get(r.id)!, summary: "withdrawn" })));
    await wakeCallJobs(db, out.map((r) => r.id));
    return out;
  });
  if (ended.length) dropQueueCache(db);
  return ended.map((r) => r.id);
}

/**
 * Withdraws the open calls of a job, or of every job except resuming ones and the jobs `exceptJobs`, and finishes their runs. With `keepOpenRuns` (the job
 * ended for the runner's sake, not its own) the calls open task runs wait on stay (openRunCall): the task's next job takes them.
 */
export async function withdrawJobCalls(db: Db, reason: string, jobId?: number, o: { keepOpenRuns?: boolean; exceptJobs?: readonly number[] } = {}): Promise<number> {
  return (await withdrawWhere(db, reason, Date.now(), (eb) => eb.and([eb("state", "in", ["queued", "leased"]),
    jobId === undefined ? eb("job_id", "is not", null) : eb("job_id", "=", jobId), eb("job_id", "not in", resumingJobs(db)),
    ...(o.exceptJobs?.length ? [inList(db, "job_id", [...o.exceptJobs], "bigint", true)] : []),
    ...(o.keepOpenRuns ? [eb.not(openRunCall(db, eb, "remote_calls.id"))] : [])]))).length;
}

const splitRef = (r: string): { repo: string; number: number } => ({ repo: r.slice(0, r.lastIndexOf("#")), number: Number(r.slice(r.lastIndexOf("#") + 1)) });

const onlyItem = (eb: Eb, it: { repo: string; number: number }): Expression<SqlBool> => {
  const items = () => schemaEb(eb).selectFrom("main.remote_call_items as ci").where("ci.call_id", "=", ref<number>("remote_calls.id"));
  return eb.and([eb.exists(items().select(eb.lit(1).as("one")).where("ci.repo", "=", it.repo).where("ci.number", "=", it.number)),
    eb(items().select((e) => e.fn.countAll<number>().as("n")), "=", 1)]);
};

/**
 * Withdraws the open queued calls whose only item is `ref`. The error of those not bound to a person starts with ITEM_WITHDRAWN_PREFIX, so the
 * jobs awaiting them skip the item; a call bound to a person (a maintainer's conversation turn) fails with `reason`, as its job handles.
 */
export async function withdrawItemCalls(db: Db, refStr: string, reason: string): Promise<number> {
  const it = splitRef(refStr), now = Date.now();
  const [free, bound] = [await withdrawWhere(db, `${ITEM_WITHDRAWN_PREFIX}${reason}`, now, (eb) => eb.and([eb("state", "=", "queued"), eb("for_login", "is", null), onlyItem(eb, it)]), { declare: true }),
    await withdrawWhere(db, reason, now, (eb) => eb.and([eb("state", "=", "queued"), eb("for_login", "is not", null), onlyItem(eb, it)]), { declare: true })];
  return free.length + bound.length;
}

/**
 * Withdraws the open (queued or leased) calls of one task's work, whose task ended: the calls `ids`, and the calls of `promptIds`
 * whose only item is `item`. A leased call's Task Runner is answered 410 at its next heartbeat and stops it, freeing its slot.
 * The caller's await sees the call failed with `reason`. Returns the ids withdrawn.
 */
export async function withdrawWorkCalls(db: Db, a: { ids: readonly number[]; item?: { repo: string; number: number }; promptIds?: readonly string[]; reason: string }): Promise<number[]> {
  const prompts = a.item && a.promptIds?.length ? { item: a.item, ids: [...a.promptIds] } : null;
  if (!a.ids.length && !prompts) return [];
  return await withdrawWhere(db, a.reason, Date.now(), (eb) => eb.and([eb("state", "in", ["queued", "leased"]), eb.or([
    ...(a.ids.length ? [inList(db, "remote_calls.id", [...a.ids], "bigint")] : []),
    ...(prompts ? [eb.and([inList(db, "remote_calls.prompt_id", prompts.ids), onlyItem(eb, prompts.item)])] : []),
  ])]), { declare: true });
}

/**
 * Withdraws the queued calls of the automatic path whose only item is `ref`, once a person started or approved its workflow: calls of jobs of
 * `steps` (the steps with an approved lane) outside that lane, not bound to a person. The person's lane works the item from then on.
 */
export async function withdrawUnownedItemCalls(db: Db, a: { ref: string; steps: readonly string[]; reason: string }): Promise<number> {
  if (!a.steps.length) return 0;
  const it = splitRef(a.ref);
  return (await withdrawWhere(db, `${ITEM_WITHDRAWN_PREFIX}${a.reason}`, Date.now(), (eb) => eb.and([eb("state", "=", "queued"), eb("job_id", "is not", null),
    eb("for_login", "is", null), inList(db, "step", [...a.steps]), eb.not(approvedLaneJob(db, eb, "remote_calls.job_id")), onlyItem(eb, it)]))).length;
}

/**
 * Withdraws the queued calls that name one of `refs` and whose items all merged or closed (itemsGoneExpr): sync calls it for the items it
 * saw merge or close. Returns the ids withdrawn.
 */
export async function withdrawGoneItemCalls(db: Db, refs: readonly { repo: string; number: number }[], now: number = Date.now()): Promise<number[]> {
  if (!refs.length) return [];
  const named = (eb: Eb) => eb.exists(schemaEb(eb).selectFrom("main.remote_call_items as ni").select(eb.lit(1).as("one")).where("ni.call_id", "=", ref<number>("remote_calls.id"))
    .where(tupleIn(db, ["ni.repo", "ni.number"], refs.map((r) => [r.repo, r.number] as const), ["text", "bigint"])));
  return await withdrawGone(db, now, named);
}

/** Withdraws every queued call whose items all merged or closed (itemsGoneExpr), however they got there: the maintenance sweep's backstop for sync. Returns the ids withdrawn. */
export async function withdrawGoneCalls(db: Db, now: number = Date.now()): Promise<number[]> {
  return await withdrawGone(db, now, () => null);
}

const withdrawGone = async (db: Db, now: number, more: (eb: Eb) => Expression<SqlBool> | null): Promise<number[]> =>
  await withdrawWhere(db, `${ITEM_WITHDRAWN_PREFIX}every item it names was merged or closed`, now, (eb) => eb.and([eb("state", "=", "queued"), ...[more(eb)].filter((x) => x !== null),
    itemsGoneExpr(eb, "remote_calls.id", { lane: "remote_calls.lane", promptId: "remote_calls.prompt_id", forLogin: "remote_calls.for_login" })]), { declare: true });

/** Sets the claim level of the queued calls of each item (the highest level named when a call has several items). */
export async function setCallLevels(db: Db, rows: { ref: string; level: number }[]): Promise<number> {
  if (!rows.length) return 0;
  const q = queryDb(db);
  const v = valuesTable(db, rows.map((r) => ({ ...splitRef(r.ref), level: r.level })), { repo: "text", number: "bigint", level: "bigint" }, "v");
  const named = (eb: Eb) => schemaEb(eb).selectFrom("main.remote_call_items as ci").innerJoin(v, (j) => j.onRef("v.repo", "=", "ci.repo").onRef("v.number", "=", "ci.number")).where("ci.call_id", "=", ref<number>("remote_calls.id"));
  const r = await q.run(q.k.updateTable("main.remote_calls").set((eb) => ({ level: named(eb).select((e: any) => e.fn.max("v.level").as("l")) }) as any)
    .where("state", "=", "queued").where((eb) => eb.exists(named(eb).select(eb.lit(1).as("one")))));
  if (Number(r.changes) > 0) dropQueueCache(db);
  return Number(r.changes);
}

/**
 * Of calls `ids`, those still open (queued, or leased to a Task Runner); inside a write on Postgres their rows are locked for share,
 * so a write that ends or requeues one waits for the caller's transaction (a park, src/data/jobs/park.ts).
 */
export async function openCallsOf(db: Db, ids: number[]): Promise<number[]> {
  if (!ids.length) return [];
  const q = queryDb(db);
  const sel = q.k.selectFrom("main.remote_calls").select(["id", "state"]).where(inList(db, "id", ids, "bigint")).orderBy("id");
  const rows = await q.all(db.dialect === "postgres" && db.inTransaction("write") ? sel.forShare() : sel);
  return rows.filter((r) => r.state === "queued" || r.state === "leased").map((r) => Number(r.id));
}

/** How many calls of job `jobId` ended at or after `sinceMs` and were not read: failed or done with no read mark. */
export async function callsEndedSince(db: Db, jobId: number, sinceMs: number): Promise<number> {
  const q = queryDb(db);
  const r = await q.get(q.k.selectFrom("main.remote_calls").select((eb) => eb.fn.countAll<number>().as("n")).where("job_id", "=", jobId).where("ended_at", ">=", sinceMs)
    .where("state", "in", ["done", "failed"]).where("consumed_at", "is", null));
  return Number(r?.n ?? 0);
}

/** Job `jobId`'s calls still queued or leased (Postgres: locked for share inside a write), for its park. */
export async function openCallsOfJob(db: Db, jobId: number): Promise<{ id: number; state: string }[]> {
  const q = queryDb(db);
  const sel = q.k.selectFrom("main.remote_calls").select(["id", "state"]).where("job_id", "=", jobId).where("state", "in", ["queued", "leased"]).orderBy("id");
  return (await q.all(db.dialect === "postgres" && db.inTransaction("write") ? sel.forShare() : sel)).map((r) => ({ id: Number(r.id), state: r.state }));
}

/** Of jobs `ids`, those with a call a Task Runner holds. */
export async function jobsWithLeasedCalls(db: Db, ids: number[]): Promise<Set<number>> {
  if (!ids.length) return new Set();
  const q = queryDb(db);
  const rows = await q.all(q.k.selectFrom("main.remote_calls").select("job_id").distinct().where(inList(db, "job_id", ids, "bigint")).where("state", "=", "leased"));
  return new Set(rows.map((r) => Number(r.job_id)));
}

/** Wakes the parked jobs that wait for calls `ids` (ended, given back or requeued); inside the transaction that moved them. */
export const wakeCallJobs = (db: Db, ids: readonly number[]): Promise<number> => wakeJobs(db, ids.map((id) => wakeKey.call(id)));

/**
 * Stamps `seen_at` on the calls a process awaits (a parked job's: the time its next check is due). A stamp that changes
 * nothing else takes only its row locks: run SERIALIZABLE, it failed on a lease or end of one of its calls committed meanwhile.
 */
export async function markCallersSeen(db: Db, ids: number[], now: number): Promise<void> {
  if (!ids.length) return;
  const q = queryDb(db);
  await atomically(db, 1, () => q.run(q.k.updateTable("main.remote_calls").set({ seen_at: now }).where(inList(db, "id", ids, "bigint"))));
}

/**
 * Stamps `room_seen_at` on the queued call `id` unless it holds one (a requeue clears it, a claim in between leaves it empty): a give-back check's first look that found the call's bound login able
 * to take it or not full (src/runner/core-route.ts giveBackCheck). Takes only its row lock, as markCallersSeen.
 */
export async function noteRoomSeen(db: Db, id: number, now: number): Promise<void> {
  const q = queryDb(db);
  await atomically(db, 1, () => q.run(q.k.updateTable("main.remote_calls").set({ room_seen_at: now }).where("id", "=", id).where("state", "=", "queued").where("room_seen_at", "is", null)));
}

/**
 * Clears `reply` on the done calls of the jobs and marks them read (`consumed_at`), as takeReplies does: a done call whose reply
 * is gone must not count as open, or a task's next job would take its run over and adopt an empty reply (src/task/session.ts
 * earlierCallOf). With `keepOpenRuns` (as withdrawJobCalls) not an unread reply an open task run waits on.
 */
export async function clearJobReplies(db: Db, jobIds: number[], o: { keepOpenRuns?: boolean } = {}): Promise<number> {
  if (!jobIds.length) return 0;
  const q = queryDb(db);
  return Number((await q.run(q.k.updateTable("main.remote_calls").set((eb) => ({ reply: null, consumed_at: eb.fn.coalesce("consumed_at", eb.val(Date.now())) })).where(inList(db, "job_id", jobIds, "bigint")).where("state", "=", "done").where("reply", "is not", null)
    .$if(!!o.keepOpenRuns, (b) => b.where((eb) => eb.or([eb("consumed_at", "is not", null), eb.not(openRunCall(db, eb, "remote_calls.id"))]))))).changes);
}
