// Merge lanes: one row per repo (merge_lanes) saying when its next merge pass is due and which merge job holds it. A merge job's
// workers claim due lanes, `FOR UPDATE SKIP LOCKED` on Postgres (SQLite writes one at a time), so repos pass side by side in as
// many jobs as run, and a slow repo holds only its own lane. A lane is held while its holder job runs, as a work lease is
// (src/data/jobs/leases.ts): a job that ended, was killed or went back to the queue holds nothing, and a job that resumes takes its
// own lanes back first. A held lane is asleep (due_at null) until a wake during the pass sets it. A lane wakes when its repo's merge
// queue changes (the core's `request-merge` and `leave-merge` effects), on a push to its default branch or a car's CI that ended,
// when the train's wait ends, and when its own pass left work (the queue or a car in flight: polled, since CI and the default
// branch move outside AutoCraft). Every statement here is one round trip.
import type { ExpressionBuilder } from "kysely";
import type { Db } from "../../db/index.ts";
import type { DB } from "../../db/types.ts";
import * as kx from "../../db/kx.ts";
import { queryDb } from "../../db/query-db.ts";
import { retryRows } from "../../db/rows.ts";
import { ACTIVE_BATCH } from "./types.ts";

/**
 * A lane is its holder's while the holder job runs. The lease is the fallback for a job row left running by a holder that is gone:
 * longer than any merge job lives (its deadline, grace and kill), and renewed before each landing's push (keepMergeLane).
 */
export const MERGE_LANE_LEASE_MS = 60 * 60_000;

/** A lane a worker claimed: its repo, and when it came due (its queue age runs from then; null: its own lane taken back). */
export type ClaimedLane = { repo: string; dueAt: string | null };

/** The job that holds a lane: its id and the claim it runs under (jobs.hold_epoch; null for a run no claim leased). */
export type LaneHolder = { job: number; epoch: number | null };

/**
 * Whether lane `l` is free at `at`: no holder, a holder job that is not running under the claim it took the lane in (ended, killed,
 * back in the queue, or claimed again by another process after a stall), or a holder whose job still reads running past the lease,
 * the fallback for a job row that was never ended.
 */
const laneFree = (b: ExpressionBuilder<DB, any>, l: "l" | "c", at: string) => {
  // The lane's alias is the caller's: the builder is typed for its own tables.
  const eb = b as unknown as ExpressionBuilder<DB & Record<typeof l, DB["merge_lanes"]>, typeof l>;
  return eb.or([
    eb(`${l}.holder_job`, "is", null),
    eb(`${l}.lease_until`, "<=", at),
    eb.not(eb.exists(eb.selectFrom("jobs as hj").select(eb.lit(1).as("one")).whereRef("hj.id", "=", `${l}.holder_job`).where("hj.state", "=", "running")
      .where((e) => e.or([e(`${l}.holder_epoch`, "is", null), e("hj.hold_epoch", "=", e.ref(`${l}.holder_epoch`))])))),
  ]);
};

/** The lane rows `holder` holds: its job, under the same claim. */
const heldBy = <E extends ExpressionBuilder<DB, "merge_lanes">>(eb: E, holder: LaneHolder) => eb.and([
  eb("merge_lanes.holder_job", "=", holder.job),
  holder.epoch === null ? eb("merge_lanes.holder_epoch", "is", null) : eb("merge_lanes.holder_epoch", "=", holder.epoch),
]);

/** Tracked repos with a merge queue or a car in flight whose lane is missing, or asleep and free: a wake that never came is made up for. */
const busyAsleep = (db: Db, at: string) => {
  const k = queryDb(db).k;
  return k.selectFrom((eb) => eb.selectFrom("item_state").select("repo").where("merge_head", "is not", null)
    .union(eb.selectFrom("merge_batches").select("repo").where("state", "in", ACTIVE_BATCH)).as("b"))
    .select("b.repo")
    .where("b.repo", "in", (eb) => eb.selectFrom("tracked_repos").select("name"))
    .where((eb) => eb.not(eb.exists(eb.selectFrom("merge_lanes as l").select(eb.lit(1).as("one")).whereRef("l.repo", "=", "b.repo")
      .where((e) => e.or([e("l.due_at", "is not", null), e.not(laneFree(e, "l", at))])))));
};

/** The due wakes: pending `kinds` effects (the merge wakes) whose time has come. */
const dueWakes = (db: Db, kinds: readonly string[], now: string) =>
  queryDb(db).k.selectFrom("effects").where("kind", "in", kinds).where("state", "=", "pending").where("next_at", "<=", now);

/**
 * Wakes lanes: each tracked repo with a due wake (`kinds`) is due at `at`, and so is each busy repo whose lane is missing, or asleep
 * and free; the wakes are done, and so are the due wakes of repos no longer tracked, which no pass takes. A lane already due earlier
 * keeps its time. One round trip: the lanes' upsert, then the wakes of repos whose lane is due by then (a wake stored between the
 * two stays pending for the next call). Returns the wakes it took.
 */
export async function wakeMergeLanes(db: Db, kinds: readonly string[], now: string, at: string): Promise<number> {
  const q = queryDb(db);
  const woken = (k: typeof q.k) => k.selectFrom(() => dueWakes(db, kinds, now).select("repo").union(busyAsleep(db, at)).as("w"))
    .select((eb) => ["w.repo", eb.val(at).as("due_at")])
    .where("w.repo", "in", (eb) => eb.selectFrom("tracked_repos").select("name"));
  const [, done] = await retryRows(db, () => q.batch([
    q.k.insertInto("merge_lanes").columns(["repo", "due_at"]).expression(woken(q.k))
      .onConflict((oc) => oc.column("repo").doUpdateSet({ due_at: (eb) => eb.ref("excluded.due_at") })
        .where((eb) => eb.or([eb("merge_lanes.due_at", "is", null), eb("merge_lanes.due_at", ">", eb.ref("excluded.due_at"))]))),
    q.k.updateTable("effects").set((eb) => ({ state: "done", tries: eb("tries", "+", 1), done_at: now }))
      .where("kind", "in", kinds).where("state", "=", "pending").where("next_at", "<=", now)
      .where((eb) => eb.or([
        eb("repo", "in", eb.selectFrom("merge_lanes").select("repo").where("due_at", "<=", at)),
        eb("repo", "is", null),
        eb("repo", "not in", eb.selectFrom("tracked_repos").select("name")),
      ])),
  ], { rows: true }));
  return done?.changes ?? 0;
}

/** Makes `repo`'s lane due at `at` unless it is due earlier (a push to its default branch, a car's CI that ended). One statement. */
export async function wakeMergeLane(db: Db, repo: string, at: string): Promise<void> {
  const q = queryDb(db);
  await retryRows(db, () => q.batch([q.k.insertInto("merge_lanes").values({ repo, due_at: at })
    .onConflict((oc) => oc.column("repo").doUpdateSet({ due_at: (eb) => eb.ref("excluded.due_at") })
      .where((eb) => eb.or([eb("merge_lanes.due_at", "is", null), eb("merge_lanes.due_at", ">", eb.ref("excluded.due_at"))])))], { rows: true }));
}

/**
 * Claims up to `limit` due and free lanes (laneFree) for `holder` until `leaseUntil`, the earliest due first; with `own` (the job's
 * first claim) also the lanes `holder` itself holds under the same claim, due or not and before any other: a job that resumed under
 * its claim takes back the lanes it held. `skip`: the repos whose passes run in the caller now. A claimed lane is asleep while held:
 * a wake during the pass makes it due. One statement; on Postgres a lane another worker is claiming is passed over, not waited for.
 */
export async function claimMergeLanes(db: Db, o: { holder: LaneHolder; at: string; leaseUntil: string; limit: number; own?: boolean; skip?: readonly string[] }): Promise<ClaimedLane[]> {
  if (o.limit <= 0) return [];
  const q = queryDb(db);
  const own = (e: ExpressionBuilder<DB & { c: DB["merge_lanes"] }, "c">) => e.and([
    e("c.holder_job", "=", o.holder.job),
    o.holder.epoch === null ? e("c.holder_epoch", "is", null) : e("c.holder_epoch", "=", o.holder.epoch),
  ]);
  const [r] = await q.batch([q.k.updateTable("merge_lanes")
    .set((eb) => ({ waited_from: eb.ref("due_at"), due_at: null, lease_until: o.leaseUntil, holder_job: o.holder.job, holder_epoch: o.holder.epoch, claimed_at: o.at }))
    .where("repo", "in", (eb) => eb.selectFrom("merge_lanes as c").select("c.repo")
      .where((e) => e.or([
        e.and([e("c.due_at", "<=", o.at), laneFree(e, "c", o.at)]),
        ...(o.own ? [own(e)] : []),
      ]))
      .where("c.repo", "in", (e) => e.selectFrom("tracked_repos").select("name"))
      .$if(!!o.skip?.length, (b) => b.where("c.repo", "not in", [...o.skip!]))
      // Its own lanes first (they are asleep: due_at null), then the earliest due; NULL sorts alike on both databases.
      .$if(!!o.own, (b) => b.orderBy((e) => e.case().when(own(e)).then(0).else(1).end()))
      .orderBy((e) => e.fn.coalesce("c.due_at", e.val(""))).orderBy("c.repo").limit(o.limit)
      .$if(db.dialect === "postgres", (b) => b.forUpdate().skipLocked()))
    .returning(["repo", "waited_from"])], { rows: true });
  return (r?.rows ?? []).map((x) => ({ repo: String(x.repo), dueAt: (x.waited_from as string | null) ?? null }));
}

/**
 * Whether `holder` still holds `repo`'s lane, renewing its lease to `leaseUntil`: the lane names its job and claim, and that job
 * runs under that claim. A landing asks right before it pushes, so a pass whose lane another job took, or whose own job was claimed
 * again elsewhere, does not push beside that job's pass. One statement.
 */
export async function keepMergeLane(db: Db, repo: string, holder: LaneHolder, leaseUntil: string): Promise<boolean> {
  const q = queryDb(db);
  const [r] = await q.batch([q.k.updateTable("merge_lanes").set({ lease_until: leaseUntil }).where("repo", "=", repo).where((eb) => heldBy(eb, holder))
    .where((eb) => eb.exists(eb.selectFrom("jobs as hj").select(eb.lit(1).as("one")).where("hj.id", "=", holder.job).where("hj.state", "=", "running")
      .$if(holder.epoch !== null, (b) => b.where("hj.hold_epoch", "=", holder.epoch!))))
    .returning(["repo"])], { rows: true });
  return (r?.rows ?? []).length > 0;
}

/** A landing found its repo's merge lane no longer its job's (keepMergeLane): another job's pass has the repo; nothing failed. */
export class MergeLaneLost extends Error {
  constructor(repo: string, holder: LaneHolder, car: string) {
    super(`the merge lane of ${repo} is no longer held by job ${holder.job}; the landing of ${car} stopped before its push`);
    this.name = "MergeLaneLost";
  }
}

/**
 * Ends `holder`'s pass of `repo`'s lane: free again; due when a wake came during the pass (at the wake's time), at `again` when
 * the pass left work (its time was up), at `pollAt` when it failed; else at `at` when a row joined the queue after the pass read
 * it (`queued`: the rows it read, as src/merge/adapter.ts queueMark writes them), at `pollAt` when the repo still has a merge
 * queue or a car in flight, asleep otherwise. Returns when the lane is due (null: asleep, or not `holder`'s). One statement.
 */
export async function finishMergeLane(db: Db, o: { repo: string; holder: LaneHolder; at: string; passMs: number; again: string | null; failed: boolean; pollAt: string; queued?: readonly string[] }): Promise<string | null> {
  const q = queryDb(db);
  const [r] = await q.batch([q.k.updateTable("merge_lanes").set((eb) => {
    // A wake during the pass made the lane due (claimMergeLanes left it asleep).
    const woken = eb.case().when("due_at", "is not", null).then(eb.ref("due_at"));
    const busy = eb.or([
      eb.exists(eb.selectFrom("item_state").select(eb.lit(1).as("one")).where("item_state.repo", "=", o.repo).where("item_state.merge_head", "is not", null)),
      eb.exists(eb.selectFrom("merge_batches").select(eb.lit(1).as("one")).where("merge_batches.repo", "=", o.repo).where("merge_batches.state", "in", ACTIVE_BATCH)),
    ]);
    // A queue row the pass did not read: queued (or queued again at another head) meanwhile.
    const queuedAfter = o.queued === undefined ? null : eb.exists(eb.selectFrom("item_state").select(eb.lit(1).as("one"))
      .where("item_state.repo", "=", o.repo).where("item_state.merge_head", "is not", null)
      .$if(o.queued.length > 0, (b) => b.where((e) => e(kx.concat(kx.concat(kx.concat(kx.concat("item_state.number", e.val("@")), "item_state.merge_head"), e.val("@")),
        e.fn.coalesce("item_state.merge_queued_at", e.val("null"))), "not in", [...o.queued!]))));
    const due = o.again !== null ? woken.else(eb.val<string | null>(o.again)).end()
      : o.failed ? woken.else(eb.val<string | null>(o.pollAt)).end()
      : (queuedAfter ? woken.when(queuedAfter).then(eb.val<string | null>(o.at)) : woken).when(busy).then(eb.val<string | null>(o.pollAt)).else(eb.val<string | null>(null)).end();
    return { holder_job: null, holder_epoch: null, lease_until: null, passed_at: o.at, pass_ms: Math.round(o.passMs), due_at: due };
  }).where("repo", "=", o.repo).where((eb) => heldBy(eb, o.holder)).returning(["due_at"])], { rows: true });
  return (r?.rows?.[0]?.due_at as string | null | undefined) ?? null;
}

/**
 * What the schedule needs to queue a merge job, in one wave: whether a merge wake (`kinds`) is due, the lanes due and free at `at`,
 * and whether a busy repo's lane is missing or asleep.
 */
export async function mergeLanesDue(db: Db, kinds: readonly string[], now: string, at: string): Promise<{ wake: boolean; lanes: number; asleep: boolean }> {
  const q = queryDb(db);
  const [wake, lanes, asleep] = await db.together(() => Promise.all([
    q.get(dueWakes(db, kinds, now).select("id").limit(1)),
    q.get(q.k.selectFrom("merge_lanes as l").select((eb) => eb.fn.countAll<number>().as("n")).where("l.due_at", "<=", at)
      .where((eb) => laneFree(eb, "l", at))
      .where("l.repo", "in", (eb) => eb.selectFrom("tracked_repos").select("name"))),
    q.get(busyAsleep(db, at).limit(1)),
  ]));
  return { wake: !!wake, lanes: Number(lanes?.n ?? 0), asleep: !!asleep };
}

/** Whether a merge pass holds `repo`'s lane at `at` (laneFree). */
export async function mergeLaneHeld(db: Db, repo: string, at: string): Promise<boolean> {
  const q = queryDb(db);
  return !!(await q.get(q.k.selectFrom("merge_lanes as l").select("l.repo").where("l.repo", "=", repo).where((eb) => eb.not(laneFree(eb, "l", at)))));
}

/** Every lane, for views and tests. */
export async function loadMergeLanes(db: Db): Promise<{ repo: string; dueAt: string | null; leaseUntil: string | null; holder: number | null; passedAt: string | null; passMs: number | null }[]> {
  const q = queryDb(db);
  const rows = await q.all(q.k.selectFrom("merge_lanes").select(["repo", "due_at", "lease_until", "holder_job", "passed_at", "pass_ms"]).orderBy("repo"));
  return rows.map((r) => ({ repo: r.repo, dueAt: r.due_at, leaseUntil: r.lease_until, holder: r.holder_job === null ? null : Number(r.holder_job), passedAt: r.passed_at, passMs: r.pass_ms === null ? null : Number(r.pass_ms) }));
}
