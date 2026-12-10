// Lane state and the planner's gate inputs (M07 jobs).
import type { Db } from "../../db/index.ts";
import { queryDb } from "../../db/query-db.ts";
import * as kx from "../../db/kx.ts";
import { atomically, retryRows } from "../../db/rows.ts";
import { itemsStartedSince, limitResets } from "./cross.ts";
import { loadHeldLeaseKeys } from "./leases.ts";
import { NEWER_STATE_FAILED, PACED_SUMMARY, RUNNER_STOPPED } from "./fragments.ts";
import { loadLiveJobs } from "./queue.ts";
import { nowIso, numberOf, perItemOf } from "./sql.ts";
import type { EndedJob, FpRecord, JobState, LaneInputs, LaneStateKind, LaneStatePut, LaneStateRow, StreakRow } from "./types.ts";

const PIPELINE_USER = "pipeline";
/** Pipeline jobs of the last this-many ids are looked at for failure streaks; older failures no longer delay anything. */
const STREAK_WINDOW = 20_000;
/** Failed jobs of a streak the backoff looks at. */
const STREAK_ROWS = 12;

/** The start of the UTC day that `ms` falls in, as job times are stored. */
export const dayStart = (ms: number): string => `${new Date(ms).toISOString().slice(0, 10)}T00:00:00.000Z`;

/** A job the GitHub write pacing held back, which says nothing about its items: one that ended waiting for the budget, or failed as paced. */
const notPaced = (db: Db, eb: kx.AnyEb) => eb.and([
  eb.not(kx.like(db, eb.fn.coalesce("error", eb.val("")), eb.val("write paced:%"))),
  eb.not(kx.like(db, eb.fn.coalesce("summary", eb.val("")), eb.val(`${PACED_SUMMARY}%`))),
]);

/** Postgres reads a JSON number as text. */
const laneNum = (n: unknown): number | null => (n === null || n === undefined ? null : Number(n));

/**
 * One load per planner pass: eight statements in one `together`, joined into the pass's wave. `marks` holds the
 * planner marks and the round-robin cursors, keyed by name. `streaks` keeps, per step and repo, the newest pipeline
 * jobs back to and including the last success, at most 12.
 */
export async function loadLaneInputs(db: Db, nowMs: number): Promise<LaneInputs> {
  const q = queryDb(db);
  const day = dayStart(nowMs);
  const notStopped = (eb: kx.AnyEb) => eb.and([eb(eb.fn.coalesce("error", eb.val("")), "<>", RUNNER_STOPPED), eb(eb.fn.coalesce("error", eb.val("")), "<>", NEWER_STATE_FAILED)]);
  // The PR of a job of a per-item lane, null for every other job: each PR's jobs keep their own ends and streaks.
  const laneNumber = (eb: kx.AnyEb) => eb.case().when(perItemOf(db, eb)).then(numberOf(db)).end().as("lane_number");
  const windowStart = (eb: kx.AnyEb) => eb(eb.selectFrom("jobs as mx").select((e) => e.fn.max<number>("mx.id").as("m")), "-", STREAK_WINDOW);
  const recent = q.k.selectFrom("jobs").select((eb) => ["step", "repo", "id", "state", "error", "ended_at", "items", "acted", "items_before", "acted_before", laneNumber(eb)])
    .where("id", ">", windowStart)
    .where("requested_by", "=", PIPELINE_USER).where("state", "in", ["done", "failed"])
    .where((eb) => eb.and([notStopped(eb), notPaced(db, eb)]));
  const ranked = q.k.selectFrom(recent.as("j")).select((eb) => ["j.step", "j.repo", "j.id", "j.state", "j.error", "j.ended_at", "j.items", "j.acted", "j.items_before", "j.acted_before", "j.lane_number",
    eb.fn.agg<number>("row_number").over((o) => o.partitionBy(["j.step", "j.repo", "j.lane_number"]).orderBy("j.id", "desc")).as("rn"),
    eb.fn.max<number | null>(eb.case().when("j.state", "=", "done").then(eb.ref("j.id")).end()).over((o) => o.partitionBy(["j.step", "j.repo", "j.lane_number"])).as("last_ok")]);
  const [live, used, ends, streaks, fps, resets, heldLeaseKeys, marks] = await db.together(() => Promise.all([
    loadLiveJobs(db),
    q.all(itemsStartedSince(db, day)),
    q.all(q.k.selectFrom("jobs").select((eb) => ["id", "step", "repo", "requested_by", "state", "error", "ended_at", "items", "acted", "lease_skips", "lease_skip_keys", laneNumber(eb)]).$narrowType<{ state: JobState }>()
      .where("id", "in", (eb) => eb.selectFrom(eb.selectFrom("jobs").select((e) => ["id", "step", "repo", "requested_by", laneNumber(e)])
        // A per-item job's end counts only within the streak window: there is one per PR ever worked, and the checks that read ends are about recent runs.
        .where((e) => e.and([e("ended_at", "is not", null), notStopped(e), e.or([e.not(perItemOf(db, e)), e("id", ">", windowStart(e))])])).as("e")).select((e) => e.fn.max<number>("e.id").as("m")).groupBy(["e.step", "e.repo", "e.requested_by", "e.lane_number"]))),
    q.all(q.k.selectFrom(ranked.as("r")).select(["r.step", "r.repo", "r.id", "r.state", "r.error", "r.ended_at", "r.items", "r.acted", "r.items_before", "r.acted_before", "r.lane_number"]).$narrowType<{ state: JobState }>()
      .where("r.rn", "<=", STREAK_ROWS).where((eb) => eb.or([eb("r.last_ok", "is", null), eb("r.id", ">=", eb.ref("r.last_ok"))])).orderBy("r.step").orderBy("r.repo").orderBy("r.id", "desc")),
    q.all(q.k.selectFrom("lane_state").select(["step", "repo", "value", "job_id"]).where("kind", "=", "fp")
      .where((eb) => eb.or([eb.not(itemFp(db, eb)), eb("job_id", ">", windowStart(eb))]))),
    q.all(limitResets(db)),
    loadHeldLeaseKeys(db),
    q.all(q.k.selectFrom("lane_state").select(["step", "value"]).where("kind", "in", ["mark", "cursor"])),
  ]));
  return {
    live,
    usedToday: new Map(used.map((r) => [r.step, Number(r.n)])),
    ends: (ends as EndedJob[]).map((e) => ({ ...e, lane_number: laneNum(e.lane_number) })),
    streaks: (streaks as StreakRow[]).map((r) => ({ ...r, items: laneNum(r.items), acted: laneNum(r.acted), items_before: laneNum(r.items_before), acted_before: laneNum(r.acted_before), lane_number: laneNum(r.lane_number) })),
    fps: new Map(fps.map((r): [string, FpRecord] => [`${r.step}|${r.repo}`, { job: r.job_id, fp: r.value }])),
    resets: new Map(resets.map((r) => [r.step, r.reset_at!])),
    heldLeaseKeys,
    marks: new Map(marks.map((r) => [r.step, r.value])),
  };
}

/** A per-item fingerprint row (`<step>:pr:<n>`), or the name approved-lane jobs kept theirs under before. */
const itemFp = (db: Db, eb: kx.AnyEb) => eb.or([kx.like(db, eb.ref("step"), eb.val("%:pr:%")), kx.like(db, eb.ref("step"), eb.val("%:approved:%"))]);

/**
 * One upsert for everything a pass or an apply writes: fingerprints, resets, cursors, marks. The last row of a key wins.
 * Rows go in key order, so two saves lock shared keys in the same order. Marks alone take only their row locks: each is a
 * status value computed before the write and replaced whole, which no other row depends on; tried again after a deadlock.
 */
export async function saveLaneState(db: Db, rows: LaneStatePut[]): Promise<void> {
  if (!rows.length) return;
  const q = queryDb(db);
  const at = nowIso();
  const byKey = new Map<string, LaneStatePut>();
  for (const r of rows) byKey.set(`${r.kind}\0${r.step}\0${r.repo ?? ""}`, r);
  const marks = rows.every((r) => r.kind === "mark");
  const keys = [...byKey.keys()].sort();
  const parts = kx.batches(keys.map((k) => byKey.get(k)!));
  const write = async () => {
    for (const part of parts) {
      await q.run(q.k.insertInto("lane_state").values(part.map((r) => ({ kind: r.kind, step: r.step, repo: r.repo ?? "", value: r.value, job_id: r.job_id ?? null, at })))
        .onConflict((oc) => oc.columns(["kind", "step", "repo"]).doUpdateSet(kx.excluded(["value", "job_id", "at"]))));
    }
  };
  if (marks) await retryRows(db, () => atomically(db, parts.length, write));
  else if (parts.length === 1) await write(); else await db.write(write);
}

/** Deletes state rows. */
export async function removeLaneState(db: Db, keys: { kind: LaneStateKind; step: string; repo?: string }[]): Promise<number> {
  if (!keys.length) return 0;
  const q = queryDb(db);
  return (await q.run(q.k.deleteFrom("lane_state").where(kx.tupleIn(db, ["kind", "step", "repo"], keys.map((k) => [k.kind, k.step, k.repo ?? ""]), ["text", "text", "text"])))).changes;
}

/** State rows of the kinds (all without `kinds`), keyed "kind|step|repo". */
export async function loadLaneState(db: Db, kinds?: LaneStateKind[]): Promise<Map<string, LaneStateRow>> {
  if (kinds && !kinds.length) return new Map();
  const q = queryDb(db);
  const rows = await q.all(q.k.selectFrom("lane_state").select(["kind", "step", "repo", "value", "job_id", "at"]).$narrowType<{ kind: LaneStateKind }>()
    .$if(!!kinds, (b) => b.where("kind", "in", kinds!)));
  return new Map(rows.map((r) => [`${r.kind}|${r.step}|${r.repo}`, r]));
}

/**
 * The lane_state mark of the item core's sweep (src/runner/core-steps.ts sweepStep): what the last sweep corrected and the
 * invariants found broken.
 */
export const CORE_SWEEP_MARK = "core_sweep";

/**
 * The last sweep: when it ran, the items it re-ran, and each correction (a missed event) it made with the wait kind the item
 * had. `violations` holds the last sweep's broken invariants and those earlier parts found on working, waiting or asking items
 * this sweep did not reach, each kept until the part covering its item checks it again or the item leaves those states.
 * `resumeAfter` is the item after which the next sweep's re-runs start, when this one stopped at its time slice; null or absent
 * (a mark written before the slices) when they start at the first item.
 */
export type SweepMark = {
  at: string; checked: number; corrected: { ref: string; waitKind: string | null }[]; violations: { ref: string; invariant: string; detail: string }[];
  resumeAfter?: { repo: string; number: number } | null;
};

/** Parses the stored mark; an empty or unreadable one is none. */
export function sweepMarkOf(value: string | null | undefined): SweepMark | null {
  if (!value) return null;
  try {
    const v = JSON.parse(value) as SweepMark;
    if (!(v && typeof v.at === "string" && Array.isArray(v.corrected) && Array.isArray(v.violations))) return null;
    const r: unknown = v.resumeAfter;
    const resume = r && typeof r === "object" && typeof (r as { repo?: unknown }).repo === "string" && Number.isInteger((r as { number?: unknown }).number)
      ? { repo: (r as { repo: string }).repo, number: (r as { number: number }).number } : null;
    return { ...v, resumeAfter: resume };
  } catch { return null; }
}

/** The last sweep's mark, or null. */
export async function loadSweepMark(db: Db): Promise<SweepMark | null> {
  return sweepMarkOf((await loadLaneState(db, ["mark"])).get(`mark|${CORE_SWEEP_MARK}|`)?.value);
}

export async function saveSweepMark(db: Db, mark: SweepMark): Promise<void> {
  await saveLaneState(db, [{ kind: "mark", step: CORE_SWEEP_MARK, value: JSON.stringify(mark) }]);
}

/**
 * The code version (src/runner/core-health.ts codeVersion) that last queued a sweep: new code queues one at once, since a
 * reducer change can change the wait of an item no event will touch (src/runner/core-schedule.ts).
 */
export const CORE_SWEEP_VERSION = "core_sweep_version";

export async function loadSweepVersion(db: Db): Promise<string | null> {
  const q = queryDb(db);
  const r = await q.get(q.k.selectFrom("lane_state").select(["value"]).where("kind", "=", "mark").where("step", "=", CORE_SWEEP_VERSION).where("repo", "=", ""));
  return r?.value ?? null;
}

export async function saveSweepVersion(db: Db, version: string): Promise<void> {
  await saveLaneState(db, [{ kind: "mark", step: CORE_SWEEP_VERSION, value: version }]);
}

/**
 * How far a sweep job got (src/item/sweep.ts SweepCursor, as JSON): one lane_state cursor row that names its job, so a sweep a
 * runner restart interrupted goes on where it stopped and a new sweep job starts from the first item.
 */
export async function loadSweepCursor(db: Db, jobId: number): Promise<string | null> {
  const q = queryDb(db);
  const r = await q.get(q.k.selectFrom("lane_state").select(["value", "job_id"]).where("kind", "=", "cursor").where("step", "=", CORE_SWEEP_MARK).where("repo", "=", ""));
  return r && Number(r.job_id) === jobId ? r.value : null;
}

export async function saveSweepCursor(db: Db, jobId: number, value: string): Promise<void> {
  await saveLaneState(db, [{ kind: "cursor", step: CORE_SWEEP_MARK, value, job_id: jobId }]);
}
