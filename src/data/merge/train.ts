// The bounded merge train's rows (src/merge/train): cars (`merge_batches`, `merge_batch_prs`), their runs (`merge_car_runs`), the
// PRs ejected from them (`merge_ejections`) and the default branch head the train last accepted (`merge_repo_state.main_sha`).
// The batch columns the train does not write (side, topped_up, opened_at, merge_repo_state.batch_size, train_depth, train_note) are
// left alone, apart from batch_size on a new state row, which the table requires.
import type { Db } from "../../db/index.ts";
import * as kx from "../../db/kx.ts";
import { itemDomain, mergeDomain } from "../../db/domains.ts";
import { AUTO_RULE } from "../../item/contract.ts";
import { queryDb } from "../../db/query-db.ts";
import type { Car, CarCheck, CarMember, CarRun, Ejection, EjectSource, MainMark, NewCar, Train } from "../../merge/train/types.ts";
import { addAudit } from "../control/index.ts";
import { applyLocal } from "../mirror/index.ts";
import { addStageEvents } from "../stages/index.ts";
import { refOf, short } from "./read.ts";
import { ACTIVE_BATCH, type BatchState, type CloseReason, type RebuildReason } from "./types.ts";

const CAR_COLUMNS = [
  "b.id", "b.repo", "b.branch", "b.state", "b.base_sha", "b.commit_sha", "b.below_id", "b.root_sha", "b.burst_id", "b.split_of", "b.parent_id",
  "b.pr_number", "b.pr_url", "b.fork", "b.pr_at", "b.run_ids", "b.first_failed_at", "b.failed_job", "b.ci_reruns", "b.ci_rerun_at", "b.rerun_refused_at", "b.culprit_call",
  "b.silent_rebuilt", "b.branch_gone", "b.task_id", "b.build_state", "b.merge_sha", "b.fix_at", "b.fix_task", "b.car_fixes", "b.moved", "b.summary", "b.alone", "b.created_at", "b.updated_at",
] as const;

function carViews(db: Db) {
  return queryDb(db).k.selectFrom("merge_batches as b").select((eb) => [
    ...CAR_COLUMNS,
    kx.jsonRows(db, eb.selectFrom("merge_batch_prs as bp").select(["bp.number", "bp.head_oid", "bp.resolved"]).whereRef("bp.batch_id", "=", "b.id").orderBy("bp.position")).as("members"),
  ]);
}

type CarRaw = {
  id: number; repo: string; branch: string; state: string; base_sha: string; commit_sha: string; below_id: number | null; root_sha: string | null;
  burst_id: number | null; split_of: number | null; parent_id: number | null; pr_number: number | null; pr_url: string | null; fork: string | null;
  pr_at: string | null; run_ids: string | null; first_failed_at: string | null; failed_job: string | null; ci_reruns: number; ci_rerun_at: string | null;
  rerun_refused_at: string | null; culprit_call: number | null; silent_rebuilt: number; branch_gone: number; task_id: number | null; build_state: string | null; merge_sha: string | null;
  fix_at: string | null; fix_task: number | null; car_fixes: string | null; moved: number; summary: string | null; alone: string | null; created_at: string; updated_at: string; members: string | null;
};

const numOrNull = (v: number | null): number | null => (v === null ? null : Number(v));

function runIdsOf(text: string | null): number[] {
  try {
    const v = text ? (JSON.parse(text) as unknown) : [];
    return Array.isArray(v) ? v.filter((n): n is number => Number.isInteger(n)) : [];
  } catch {
    return [];
  }
}

function toCar(raw: unknown): Car {
  const r = raw as CarRaw;
  const members = kx.parseJsonRows<{ number: number; head_oid: string; resolved: number }>(r.members)
    .map((m): CarMember => ({ number: Number(m.number), head: m.head_oid, resolved: !!Number(m.resolved) }));
  return {
    id: Number(r.id), repo: r.repo, branch: r.branch, state: r.state as BatchState, base: r.base_sha, tip: r.commit_sha, below: numOrNull(r.below_id),
    root: r.root_sha ?? r.base_sha, members, burstId: numOrNull(r.burst_id), splitOf: numOrNull(r.split_of), parentId: numOrNull(r.parent_id),
    pr: r.pr_number !== null && r.pr_url !== null ? { number: Number(r.pr_number), url: r.pr_url } : null, fork: r.fork, prAt: r.pr_at,
    runIds: runIdsOf(r.run_ids), firstFailedAt: r.first_failed_at, failedJob: r.failed_job, ciReruns: Number(r.ci_reruns), ciRerunAt: r.ci_rerun_at,
    rerunRefusedAt: r.rerun_refused_at, culpritCall: numOrNull(r.culprit_call), silentRebuilt: !!Number(r.silent_rebuilt), branchGone: !!Number(r.branch_gone), taskId: numOrNull(r.task_id),
    buildState: r.build_state as Car["buildState"], mergeSha: r.merge_sha, fixAt: r.fix_at, fixTask: numOrNull(r.fix_task), carFixes: r.car_fixes ? (JSON.parse(r.car_fixes) as number[]) : [], moved: !!Number(r.moved), summary: r.summary, alone: r.alone ?? null, createdAt: r.created_at, updatedAt: r.updated_at,
  };
}

/**
 * Active cars bottom first: the stack from the car built on the default branch up through `below`; active cars outside that one
 * stack (cars from before the train) follow by id.
 */
function stacked(cars: Car[]): Car[] {
  const byBelow = new Map<number, Car>();
  for (const c of cars) if (c.below !== null && c.burstId !== null) byBelow.set(c.below, c);
  const ids = new Set(cars.map((c) => c.id));
  const out: Car[] = [];
  let next = cars.find((c) => c.burstId !== null && (c.below === null || !ids.has(c.below)));
  while (next && !out.includes(next)) {
    out.push(next);
    next = byBelow.get(next.id);
  }
  return [...out, ...cars.filter((c) => !out.includes(c))];
}

/** The repo's train: its main mark and its active cars, bottom first. 2 statements in one wave. */
export async function loadTrain(db: Db, repo: string): Promise<Train> {
  const q = queryDb(db);
  const [rows, state] = await db.together(() => Promise.all([
    q.all(carViews(db).where("b.repo", "=", repo).where("b.state", "in", ACTIVE_BATCH).orderBy("b.id")),
    q.get(q.k.selectFrom("merge_repo_state").select(["main_sha", "main_by", "main_at"]).where("repo", "=", repo)),
  ]));
  const main: MainMark | null = state?.main_sha && state.main_at ? { sha: state.main_sha, by: state.main_by === "outside" ? "outside" : "train", at: state.main_at } : null;
  return { repo, main, cars: stacked(rows.map(toCar)) };
}

/** Cars by id, in any state. 1 statement. */
export async function loadCars(db: Db, ids: readonly number[]): Promise<Map<number, Car>> {
  if (!ids.length) return new Map();
  const rows = await queryDb(db).all(carViews(db).where(kx.inList(db, "b.id", [...ids], "bigint")));
  return new Map(rows.map((r) => { const c = toCar(r); return [c.id, c] as const; }));
}

/** The repo's `limit` most recently landed cars, newest first; a landed car's `updatedAt` is when it landed. 1 statement. */
export async function loadLandedCars(db: Db, repo: string, limit: number): Promise<Car[]> {
  const rows = await queryDb(db).all(carViews(db).where("b.repo", "=", repo).where("b.state", "=", "merged").orderBy("b.updated_at", "desc").orderBy("b.id", "desc").limit(limit),
    { label: "merge.landedCars" });
  return rows.map(toCar);
}

/**
 * Opens a layered batch in one write: cars bottom first, each with its branch name, members and `batch-start` audit row. The first car
 * is built on `cars[0].below` (or the default branch); every later one on the car before it, whose id its `below` takes. Each car's
 * `burstId` is the first car's id. Every car is of the first car's repo; the write is under that repo's merge domain.
 */
export async function openBurst(db: Db, cars: readonly NewCar[], at: string, runId: string): Promise<Car[]> {
  if (!cars.length) return [];
  const q = queryDb(db);
  const repo = cars[0]!.repo;
  if (cars.some((c) => c.repo !== repo)) throw new Error(`openBurst: cars of more than one repo (${[...new Set(cars.map((c) => c.repo))].join(", ")})`);
  const ids = await db.write(async () => {
    const prefix = `integration-${repo}-${at.slice(0, 10).replace(/-/g, "")}-`;
    const n = Number((await q.get(q.k.selectFrom("merge_batches").select((eb) => eb.fn.countAll<number>().as("n")).where("repo", "=", repo)
      .where((eb) => kx.like(db, "branch", eb.val(`${prefix}%`)))))!.n);
    const out: number[] = [];
    for (const [i, c] of cars.entries()) {
      const branch = `${prefix}${n + i + 1}`;
      const below = i === 0 ? c.below : out[i - 1]!;
      const row = (await q.get(q.k.insertInto("merge_batches").values({
        repo, branch, state: c.state ?? "checking", base_sha: c.base, commit_sha: c.tip, parent_id: c.parentId ?? null, task_id: c.taskId ?? null,
        created_at: at, updated_at: at, build_state: c.buildState ?? null, build_tries: c.buildState === "pending" ? 1 : 0, below_id: below, root_sha: c.root,
        burst_id: out[0] ?? null, split_of: c.splitOf ?? null, silent_rebuilt: c.silentRebuilt ? 1 : 0, summary: c.summary ?? null,
        car_fixes: c.carFixes?.length ? JSON.stringify(c.carFixes) : null, moved: c.moved ? 1 : 0, alone: c.alone ?? null, fix_at: c.fixAt ?? null, fix_task: c.fixTask ?? null,
        culprit_call: c.culpritCall ?? null, ci_reruns: c.ciReruns ?? 0, ci_rerun_at: c.ciRerunAt ?? null, first_failed_at: c.firstFailedAt ?? null, failed_job: c.failedJob ?? null,
      }).returning("id")))!;
      const id = Number(row.id);
      if (i === 0) await q.run(q.k.updateTable("merge_batches").set({ burst_id: id }).where("id", "=", id));
      out.push(id);
      for (const values of kx.batches(c.members.map((m, pos) => ({ batch_id: id, repo, number: m.number, head_oid: m.head, position: pos, resolved: m.resolved ? 1 : 0 }))))
        await q.run(q.k.insertInto("merge_batch_prs").values(values));
      await addAudit(db, [{ login: "batch", action: "batch-start", target: `${repo}:${branch}`, at, details: { run: runId, base: c.base, prs: c.members.map((m) => m.number), burst: out[0], below } }]);
    }
    return out;
  }, { locks: [mergeDomain(repo)] });
  const opened = await loadCars(db, ids);
  return ids.map((id) => opened.get(id)!);
}

/** The fields of a car the train changes after it opens. */
export type CarPatch = Partial<Pick<Car,
  "state" | "tip" | "summary" | "pr" | "fork" | "prAt" | "runIds" | "firstFailedAt" | "failedJob" | "ciReruns" | "ciRerunAt" | "rerunRefusedAt" | "culpritCall" | "branchGone" | "taskId" | "buildState" | "mergeSha" | "fixAt" | "fixTask">> & {
  /** Set with `state: "superseded"` by a train rebuild: why it rebuilt the car. */
  rebuildReason?: RebuildReason | CloseReason;
};
/** `onlyIf`: the update applies only to a car in one of these states (a control may have ended it meanwhile). */
export type CarUpdate = { id: number; at: string; set: CarPatch; onlyIf?: readonly BatchState[] };

function columnsOf(p: CarPatch): Record<string, string | number | null> {
  const out: Record<string, string | number | null> = {};
  if (p.state !== undefined) out.state = p.state;
  if (p.tip !== undefined) out.commit_sha = p.tip;
  if (p.summary !== undefined) out.summary = p.summary;
  if (p.pr !== undefined) { out.pr_number = p.pr?.number ?? null; out.pr_url = p.pr?.url ?? null; }
  if (p.fork !== undefined) out.fork = p.fork;
  if (p.prAt !== undefined) out.pr_at = p.prAt;
  if (p.runIds !== undefined) out.run_ids = JSON.stringify(p.runIds);
  if (p.firstFailedAt !== undefined) out.first_failed_at = p.firstFailedAt;
  if (p.failedJob !== undefined) out.failed_job = p.failedJob;
  if (p.ciReruns !== undefined) out.ci_reruns = p.ciReruns;
  if (p.ciRerunAt !== undefined) out.ci_rerun_at = p.ciRerunAt;
  if (p.rerunRefusedAt !== undefined) out.rerun_refused_at = p.rerunRefusedAt;
  if (p.culpritCall !== undefined) out.culprit_call = p.culpritCall;
  if (p.branchGone !== undefined) out.branch_gone = p.branchGone ? 1 : 0;
  if (p.taskId !== undefined) out.task_id = p.taskId;
  if (p.buildState !== undefined) out.build_state = p.buildState;
  if (p.mergeSha !== undefined) out.merge_sha = p.mergeSha;
  if (p.rebuildReason !== undefined) out.rebuild_reason = p.rebuildReason;
  if (p.fixAt !== undefined) out.fix_at = p.fixAt;
  if (p.fixTask !== undefined) out.fix_task = p.fixTask;
  return out;
}

/** Applies the updates to cars of `repo` in one write, under the repo's merge domain; the ids of the cars that changed. One statement per update. */
export async function updateCars(db: Db, repo: string, rows: readonly CarUpdate[]): Promise<number[]> {
  if (!rows.length) return [];
  const q = queryDb(db);
  return await db.write(async () => {
    const changed: number[] = [];
    for (const r of rows) {
      const set = { ...columnsOf(r.set), updated_at: r.at };
      const out = await q.all(q.k.updateTable("merge_batches").set(set).where("id", "=", r.id).where("repo", "=", repo)
        .$if(!!r.onlyIf?.length, (u) => u.where("state", "in", [...r.onlyIf!])).returning("id"));
      if (out.length) changed.push(r.id);
    }
    return changed;
  }, { locks: [mergeDomain(repo)] });
}

/**
 * Records that car `car` landed: the car merged at `mainSha`, a `merges` row, the mirror's merged state, a stage event and a `merge`
 * audit row per member. A `merges` row's path is read from the member's item row in the same statement: `maintainer` when a person
 * approved the merge, `rule` when the automatic merge rule did, and `rule` when the row names no person, so a merge nobody can be
 * shown to have approved never counts toward an author's standing (loadAuthorHistory). Returns the state the car was in (a control may have ended it while the push ran; the landing still counts).
 * A car recorded as landed already writes nothing again. Under the repo's merge domain and each member's item domain, whose mirror
 * rows it writes.
 */
export async function recordCarLanded(db: Db, r: {
  repo: string; car: number; at: string; mainSha: string; runId: string; by: string;
  members: readonly { number: number; head: string; ci?: string | null; mergeable?: string | null }[];
}): Promise<{ was: BatchState }> {
  const q = queryDb(db);
  return await db.write(async () => {
    const b = await q.get(q.k.selectFrom("merge_batches").select(["repo", "branch", "state"]).where("id", "=", r.car).where("repo", "=", r.repo));
    if (!b) throw new Error(`no car ${r.car} in ${r.repo}`);
    const was = b.state as BatchState;
    if (was === "merged") return { was };
    await q.run(q.k.updateTable("merge_batches").set({ state: "merged", summary: null, merge_sha: r.mainSha, updated_at: r.at }).where("id", "=", r.car));
    for (const part of kx.batches(r.members.map((m) => ({
      repo: b.repo, number: m.number, head_oid: m.head, run_id: r.runId, at: r.at, method: "merge", outcome: "merged", ci: m.ci ?? "success", mergeable: m.mergeable ?? "MERGEABLE",
    })))) {
      const v = kx.valuesTable(db, part, { repo: "text", number: "bigint", head_oid: "text", run_id: "text", at: "text", method: "text", outcome: "text", reason: "text", ci: "text", mergeable: "text" }, "v");
      const rows = q.k.selectFrom(v).leftJoin("item_state as s", (j) => j.onRef("s.repo", "=", "v.repo").onRef("s.number", "=", "v.number"))
        .select((eb) => ["v.repo", "v.number", "v.head_oid", "v.run_id", "v.at",
          eb.case().when(eb.and([eb("s.approved_by", "is not", null), eb("s.approved_by", "<>", AUTO_RULE)])).then(eb.val("maintainer")).else(eb.val("rule")).end().as("path"),
          "v.method", "v.outcome", "v.reason", "v.ci", "v.mergeable"]);
      await q.run(q.k.insertInto("merges").columns(["repo", "number", "head_oid", "run_id", "at", "path", "method", "outcome", "reason", "ci", "mergeable"]).expression(rows as any));
    }
    if (r.members.length) {
      await applyLocal(db, r.members.map((m) => ({ kind: "merged" as const, repo: b.repo, number: m.number, at: r.at })));
      await addStageEvents(db, r.members.map((m) => ({ repo: b.repo, number: m.number, stage: "merged", at: r.at, actor: r.by, note: `merge in ${b.branch} at ${short(m.head)}` })));
    }
    await addAudit(db, [
      ...(ACTIVE_BATCH.includes(was) ? [] : [{ login: r.by, action: "batch-merged-after-end", target: `${b.repo}:${b.branch}`, at: r.at, details: { run: r.runId, was, prs: r.members.map((m) => m.number) } }]),
      ...r.members.map((m) => ({ login: r.by, action: "merge", target: refOf(b.repo, m.number), at: r.at, details: { run: r.runId, head: m.head, method: "merge", batch: b.branch } })),
    ]);
    return { was };
  }, { locks: [...r.members.map((m) => itemDomain({ repo: r.repo, number: m.number })), mergeDomain(r.repo)] });
}

/** merge_repo_state.batch_size stays NOT NULL until the column is dropped; the train does not read it. */
const BATCH_SIZE_COLUMN = 20;

/** Sets the default branch head the train accepted, and ends the series of outside pushes it waited on (OutsideSeen). 1 statement. */
export async function saveMainMark(db: Db, repo: string, mark: MainMark): Promise<void> {
  const q = queryDb(db);
  // An upsert of one row with values computed beforehand: a row write, one round trip.
  await q.batch([q.k.insertInto("merge_repo_state").values({ repo, batch_size: BATCH_SIZE_COLUMN, updated_at: mark.at, main_sha: mark.sha, main_by: mark.by, main_at: mark.at, outside_sha: null, outside_at: null, outside_first: null })
    .onConflict((oc) => oc.column("repo").doUpdateSet(kx.excluded(["main_sha", "main_by", "main_at", "updated_at", "outside_sha", "outside_at", "outside_first"])))], { rows: true });
}

/** The outside push the train waits on to settle (src/merge/train/outside.ts outsideSettle): its head, since when, and the series' start. */
export type OutsideSeen = { head: string; at: string; first: string };

/** The repo's outside push waited on, or null. 1 statement. */
export async function loadOutsideSeen(db: Db, repo: string): Promise<OutsideSeen | null> {
  const q = queryDb(db);
  const r = await q.get(q.k.selectFrom("merge_repo_state").select(["outside_sha", "outside_at", "outside_first"]).where("repo", "=", repo));
  return r?.outside_sha && r.outside_at && r.outside_first ? { head: r.outside_sha, at: r.outside_at, first: r.outside_first } : null;
}

/** Sets or clears (null) the repo's outside push waited on. 1 statement. */
export async function saveOutsideSeen(db: Db, repo: string, seen: OutsideSeen | null, at: string): Promise<void> {
  const q = queryDb(db);
  await db.write(() => q.run(q.k.insertInto("merge_repo_state").values({ repo, batch_size: BATCH_SIZE_COLUMN, updated_at: at, outside_sha: seen?.head ?? null, outside_at: seen?.at ?? null, outside_first: seen?.first ?? null })
    .onConflict((oc) => oc.column("repo").doUpdateSet(kx.excluded(["outside_sha", "outside_at", "outside_first", "updated_at"])))), { locks: [mergeDomain(repo)] });
}

/**
 * What the train remembers of the repo's PRs from pass to pass, by PR number: `unreadable`, a head its clone could not read (src/merge/train/pass.ts
 * unreadable heads: `fails` in a row, out of cars until `until`, null past the last period); `single`, the PR head and default branch
 * head of the last car-of-one try; `stale`, the stale CI check's answer (src/merge/train/risk.ts staleRisk): the PR head and default branch
 * head it was read at, and why the PR's CI is stale, or null. `at`: when each was noted. `version`: the code version that noted them (a
 * release forgets them, except `stale`: a git read of the PR head, which no release changes).
 */
export type TrainMarks = {
  version: string | null;
  unreadable: Record<string, { head: string; why: string; fails: number; until: string | null; at: string }>;
  single: Record<string, { head: string; main: string; at: string }>;
  stale: Record<string, { head: string; main: string; text: string | null }>;
};

/** The repo's train marks (empty when none are stored). 1 statement. */
export async function loadTrainMarks(db: Db, repo: string): Promise<TrainMarks> {
  const q = queryDb(db);
  const r = await q.get(q.k.selectFrom("merge_repo_state").select(["train_marks"]).where("repo", "=", repo));
  try {
    const v = JSON.parse(r?.train_marks ?? "{}") as Partial<TrainMarks>;
    return { version: v.version ?? null, unreadable: v.unreadable ?? {}, single: v.single ?? {}, stale: v.stale ?? {} };
  } catch {
    return { version: null, unreadable: {}, single: {}, stale: {} };
  }
}

/** Stores the repo's train marks. 1 statement, a row write. */
export async function saveTrainMarks(db: Db, repo: string, marks: TrainMarks, at: string): Promise<void> {
  const q = queryDb(db);
  await q.batch([q.k.insertInto("merge_repo_state").values({ repo, batch_size: BATCH_SIZE_COLUMN, updated_at: at, train_marks: JSON.stringify(marks) })
    .onConflict((oc) => oc.column("repo").doUpdateSet(kx.excluded(["train_marks", "updated_at"])))], { rows: true });
}

/** Records the runs of car `car` (a run read again replaces its row). */
export async function recordCarRuns(db: Db, repo: string, car: number, runs: readonly CarRun[]): Promise<void> {
  if (!runs.length) return;
  const q = queryDb(db);
  await db.write(async () => {
    for (const part of kx.batches(runs.map((r) => ({
      repo, batch_id: car, run_id: r.runId, workflow: r.workflow, created_at: r.createdAt, started_at: r.startedAt, completed_at: r.completedAt, conclusion: r.conclusion, cancelled: r.cancelled ? 1 : 0,
    })))) {
      await q.run(q.k.insertInto("merge_car_runs").values(part)
        .onConflict((oc) => oc.columns(["batch_id", "run_id"]).doUpdateSet(kx.excluded(["workflow", "created_at", "started_at", "completed_at", "conclusion", "cancelled"]))));
    }
  }, { locks: [mergeDomain(repo)] });
}

/**
 * Makes the stored checks of car `car` equal `checks`: a row is written only when it differs, and a check gone from the tip is removed,
 * so an unchanged read writes nothing (the queue page refreshes on writes). 1 read and at most 1 write.
 */
export async function recordCarChecks(db: Db, repo: string, car: number, checks: readonly CarCheck[]): Promise<void> {
  const q = queryDb(db);
  const had = new Map((await loadCarChecks(db, [car])).get(car)?.map((c) => [c.name, c] as const) ?? []);
  const same = (a: CarCheck, b: CarCheck) => a.role === b.role && a.status === b.status && a.conclusion === b.conclusion && a.startedAt === b.startedAt && a.completedAt === b.completedAt && a.url === b.url;
  const changed = checks.filter((c) => { const h = had.get(c.name); return !h || !same(h, c); });
  const gone = [...had.keys()].filter((n) => !checks.some((c) => c.name === n));
  if (!changed.length && !gone.length) return;
  await db.write(async () => {
    for (const part of kx.batches(changed.map((c) => ({
      repo, batch_id: car, name: c.name, role: c.role, status: c.status, conclusion: c.conclusion, started_at: c.startedAt, completed_at: c.completedAt, url: c.url,
    })))) {
      await q.run(q.k.insertInto("merge_car_checks").values(part)
        .onConflict((oc) => oc.columns(["batch_id", "name"]).doUpdateSet(kx.excluded(["role", "status", "conclusion", "started_at", "completed_at", "url"]))));
    }
    if (gone.length) await q.run(q.k.deleteFrom("merge_car_checks").where("batch_id", "=", car).where("name", "in", gone));
  }, { locks: [mergeDomain(repo)] });
}

/** Cars whose stored required checks loadRequiredCheckNames joins. */
const REQUIRED_CARS = 10;

/**
 * The checks the default branch's rules required in `repo`, as the REQUIRED_CARS newest cars that stored any required check read
 * them (role `required`, joined: a car read before a check reported lacks it); none when no car stored one. 1 statement.
 */
export async function loadRequiredCheckNames(db: Db, repo: string): Promise<Set<string>> {
  const q = queryDb(db);
  return requiredCheckNamesFrom(await q.all(requiredCheckNamesQuery(db, repo), { label: "merge.requiredCheckNames" }));
}

/** loadRequiredCheckNames' statement. */
export function requiredCheckNamesQuery(db: Db, repo: string) {
  const q = queryDb(db);
  const cars = q.k.selectFrom("merge_car_checks").select("batch_id").distinct().where("repo", "=", repo).where("role", "=", "required")
    .orderBy("batch_id", "desc").limit(REQUIRED_CARS);
  return q.k.selectFrom("merge_car_checks").select("name").distinct().where("repo", "=", repo).where("role", "=", "required").where("batch_id", "in", cars);
}

/** The names of requiredCheckNamesQuery's rows. */
export const requiredCheckNamesFrom = (rows: readonly unknown[]): Set<string> => new Set((rows as { name: string }[]).map((r) => r.name));

/** The stored checks of cars `ids`, by car, in name order. 1 statement. */
export async function loadCarChecks(db: Db, ids: readonly number[]): Promise<Map<number, CarCheck[]>> {
  const out = new Map<number, CarCheck[]>();
  if (!ids.length) return out;
  const q = queryDb(db);
  const rows = await q.all(q.k.selectFrom("merge_car_checks").select(["batch_id", "name", "role", "status", "conclusion", "started_at", "completed_at", "url"])
    .where(kx.inList(db, "batch_id", [...ids], "bigint")).orderBy("name"), { label: "merge.carChecks" });
  for (const r of rows) {
    const list = out.get(Number(r.batch_id)) ?? [];
    list.push({ name: r.name, role: r.role === "required" || r.role === "optional" ? r.role : "other", status: r.status, conclusion: r.conclusion, startedAt: r.started_at, completedAt: r.completed_at, url: r.url });
    out.set(Number(r.batch_id), list);
  }
  return out;
}

/**
 * Cars that members left (`left-car` item events of `repo` from `since`), by car: the PR and why. Read from the members' item
 * histories because that is where the train records each leaving. 1 statement.
 */
export async function loadCarLeaves(db: Db, repo: string, since: string, ids: readonly number[]): Promise<Map<number, { number: number; at: string; reason: string }[]>> {
  const out = new Map<number, { number: number; at: string; reason: string }[]>();
  if (!ids.length) return out;
  const q = queryDb(db);
  const rows = await q.all(q.k.selectFrom("item_events").select(["number", "at", "data"])
    .where("repo", "=", repo).where("kind", "=", "merge-event").where("at", ">=", since).where((eb) => kx.like(db, "data", eb.val('%"left-car"%')))
    .orderBy("at").orderBy("id"), { label: "merge.carLeaves" });
  for (const r of rows) {
    let m: { kind?: string; car?: number; reason?: string } | undefined;
    try { m = r.data ? (JSON.parse(r.data) as { event?: typeof m }).event : undefined; } catch { /* a malformed row is skipped */ }
    if (m?.kind !== "left-car" || typeof m.car !== "number" || !ids.includes(m.car)) continue;
    const list = out.get(m.car) ?? [];
    list.push({ number: Number(r.number), at: r.at, reason: String(m.reason ?? "") });
    out.set(m.car, list);
  }
  return out;
}

/** The repo's car runs created at or after `since`, oldest first. 1 statement. */
export async function loadCarRuns(db: Db, repo: string, since: string): Promise<(CarRun & { car: number })[]> {
  const q = queryDb(db);
  const rows = await q.all(q.k.selectFrom("merge_car_runs").select(["batch_id", "run_id", "workflow", "created_at", "started_at", "completed_at", "conclusion", "cancelled"])
    .where("repo", "=", repo).where("created_at", ">=", since).orderBy("created_at").orderBy("run_id"), { label: "merge.carRuns" });
  return rows.map((r) => ({
    car: Number(r.batch_id), runId: Number(r.run_id), workflow: r.workflow, createdAt: r.created_at, startedAt: r.started_at, completedAt: r.completed_at,
    conclusion: r.conclusion, cancelled: !!Number(r.cancelled),
  }));
}

export type NewEjection = { repo: string; number: number; head: string; car: number | null; at: string; source: EjectSource; reason: string | null };

/** Records ejections, under their repos' merge domains; their ids in order. */
export async function recordEjections(db: Db, rows: readonly NewEjection[]): Promise<number[]> {
  if (!rows.length) return [];
  const q = queryDb(db);
  const repos = [...new Set(rows.map((r) => r.repo))];
  return await db.write(async () => {
    const ids: number[] = [];
    for (const r of rows) {
      const row = (await q.get(q.k.insertInto("merge_ejections").values({ repo: r.repo, number: r.number, head: r.head, batch_id: r.car, at: r.at, source: r.source, reason: r.reason, outcome: null })
        .returning("id")))!;
      ids.push(Number(row.id));
    }
    return ids;
  }, { locks: repos.map(mergeDomain) });
}

/**
 * Settles open ejections of `repo`: `held` when the failure left with the PR, `wrong` when it stayed. A settled row is left as it is.
 * 1 statement.
 */
export async function settleEjections(db: Db, repo: string, ids: readonly number[], outcome: "held" | "wrong"): Promise<void> {
  if (!ids.length) return;
  const q = queryDb(db);
  await db.write(() => q.run(q.k.updateTable("merge_ejections").set({ outcome }).where(kx.inList(db, "id", [...ids], "bigint")).where("repo", "=", repo).where("outcome", "is", null)),
    { locks: [mergeDomain(repo)] });
}

/** The repo's ejections at or after `since` (all when null), oldest first; `open` keeps only those not settled. 1 statement. */
export async function loadEjections(db: Db, repo: string, o: { since?: string | null; open?: boolean } = {}): Promise<Ejection[]> {
  const q = queryDb(db);
  const rows = await q.all(q.k.selectFrom("merge_ejections").select(["id", "repo", "number", "head", "batch_id", "at", "source", "reason", "outcome"])
    .where("repo", "=", repo).$if(!!o.since, (s) => s.where("at", ">=", o.since!)).$if(!!o.open, (s) => s.where("outcome", "is", null))
    .orderBy("at").orderBy("id"), { label: "merge.ejections" });
  return rows.map((r) => ({
    id: Number(r.id), repo: r.repo, number: Number(r.number), head: r.head, car: numOrNull(r.batch_id), at: r.at, source: r.source as EjectSource, reason: r.reason,
    outcome: r.outcome === "held" || r.outcome === "wrong" ? r.outcome : null,
  }));
}

/** Active cars in any repo whose summary starts with `prefix`, oldest change first. 1 statement. */
export async function loadCarsNoted(db: Db, prefix: string): Promise<Car[]> {
  const rows = await queryDb(db).all(carViews(db).where("b.state", "in", ACTIVE_BATCH).where("b.summary", "like", `${prefix.replace(/[%_\\]/g, "")}%`).orderBy("b.updated_at"),
    { label: "merge.carsNoted" });
  return rows.map(toCar);
}

/**
 * The repo's cars in a row among its newest 50, newest first, that ended because their CI never started (state failed, summary
 * starting with `prefix`), up to the newest car whose integration PR opened: `inRow` of them, `count` of those created at or after
 * `since`, and when the last of those (`lastAt`) and of all of them (`lastInRowAt`) ended. 1 statement.
 */
export async function loadPublishFailures(db: Db, repo: string, since: string, prefix: string): Promise<{ count: number; inRow: number; lastAt: string | null; lastInRowAt: string | null }> {
  const q = queryDb(db);
  const rows = await q.all(q.k.selectFrom("merge_batches").select(["state", "pr_number", "summary", "created_at", "updated_at"]).where("repo", "=", repo)
    .where("burst_id", "is not", null).orderBy("id", "desc").limit(50), { label: "merge.publishFailures" });
  let count = 0, inRow = 0;
  let lastAt: string | null = null, lastInRowAt: string | null = null;
  for (const r of rows) {
    if (r.pr_number !== null) break;
    if (r.state !== "failed" || !(r.summary ?? "").startsWith(prefix)) continue;
    inRow++;
    if (lastInRowAt === null || r.updated_at > lastInRowAt) lastInRowAt = r.updated_at;
    if (r.created_at < since) continue;
    count++;
    if (lastAt === null || r.updated_at > lastAt) lastAt = r.updated_at;
  }
  return { count, inRow, lastAt, lastInRowAt };
}

/** An ended car whose integration branch was pushed and is not deleted yet. */
export type EndedCarBranch = { id: number; branch: string; fork: string; prNumber: number | null; state: BatchState };

/** The repo's ended cars whose integration branch was pushed and not deleted yet, oldest first, at most `limit`. 1 statement. */
export async function loadEndedCarBranches(db: Db, repo: string, limit: number): Promise<EndedCarBranch[]> {
  const q = queryDb(db);
  const rows = await q.all(q.k.selectFrom("merge_batches").select(["id", "branch", "fork", "pr_number", "state"]).where("repo", "=", repo)
    .where("state", "not in", ACTIVE_BATCH).where("fork", "is not", null).where("branch_gone", "=", 0).orderBy("id").limit(limit));
  return rows.map((r) => ({ id: Number(r.id), branch: r.branch, fork: r.fork!, prNumber: numOrNull(r.pr_number), state: r.state as BatchState }));
}

/** Records that the integration branches of cars of `repo` are deleted. 1 statement. */
export async function markCarBranchesGone(db: Db, repo: string, ids: readonly number[]): Promise<void> {
  if (!ids.length) return;
  const q = queryDb(db);
  await db.write(() => q.run(q.k.updateTable("merge_batches").set({ branch_gone: 1 }).where(kx.inList(db, "id", [...ids], "bigint")).where("repo", "=", repo)),
    { locks: [mergeDomain(repo)] });
}

/**
 * The newest ejection at each PR head that the train did not find wrong, by `<repo>#<n>@<head>`; ejections with no car are left
 * out. The item core reads them as the PR's car failure to fix (MergeFacts.ejected). 1 statement.
 */
export async function loadEjectionsAt(db: Db, heads: readonly { repo: string; number: number; head: string }[]): Promise<Map<string, Ejection & { car: number }>> {
  if (!heads.length) return new Map();
  const q = queryDb(db);
  return ejectionsFrom(await q.all(ejectionsQuery(db).where((eb) => kx.tupleIn(db, [eb.ref("repo"), eb.ref("number"), eb.ref("head")], heads.map((h) => [h.repo, h.number, h.head]), ["text", "bigint", "text"])),
    { label: "merge.ejectionsAt" }));
}

/** loadEjectionsAt's statement before its choice of heads: the ejections with a car the train did not find wrong, oldest first. */
export const ejectionsQuery = (db: Db) => queryDb(db).k.selectFrom("merge_ejections").select(["id", "repo", "number", "head", "batch_id", "at", "source", "reason", "outcome"])
  .where("batch_id", "is not", null).where((eb) => eb.or([eb("outcome", "is", null), eb("outcome", "<>", "wrong")]))
  .orderBy("at").orderBy("id");

/** The rows of ejectionsQuery by `<repo>#<n>@<head>`: the newest at each head. */
export function ejectionsFrom(rows: readonly { id: number; repo: string; number: number; head: string; batch_id: number | null; at: string; source: string; reason: string | null; outcome: string | null }[]): Map<string, Ejection & { car: number }> {
  const out = new Map<string, Ejection & { car: number }>();
  // Oldest first, so a newer ejection replaces an older one at the same head.
  for (const r of rows) {
    out.set(`${r.repo}#${Number(r.number)}@${r.head}`, {
      id: Number(r.id), repo: r.repo, number: Number(r.number), head: r.head, car: Number(r.batch_id), at: r.at, source: r.source as EjectSource, reason: r.reason,
      outcome: r.outcome === "held" ? "held" : null,
    });
  }
  return out;
}

/**
 * Sets aside the PR's ejection at `head` (car `car`): its CI fix found the failure is not the PR's, or a person said to put it in a
 * car again. Written as the `batch-again` audit row the item core reads for both cars and batch-era batches, under the item's and the
 * repo's merge domains. The item core's step, which holds only its item's domain, runs again under the writer lock to write it. It
 * is stamped `at` (now by default; the core's step passes its own time) and covers only the ejections at that head made at or before
 * it: a later ejection at the same head holds the PR again. 1 statement.
 */
export async function releaseEjection(db: Db, by: string, key: { repo: string; number: number; head: string }, car: number, why: string, at = new Date().toISOString()): Promise<void> {
  db.requireWriter("the merge train's ejections");
  await db.write(() => addAudit(db, [{ login: by, action: "batch-again", target: refOf(key.repo, key.number), at, details: { head: key.head, batch: car, summary: null, why } }]),
    { locks: [itemDomain(key), mergeDomain(key.repo)] });
}

/** Whether AutoCraft's build of commit `sha` in `repo` passed or had nothing to build: the green signal of a repo with no CI. */
export async function tipBuildPassed(db: Db, repo: string, sha: string): Promise<boolean> {
  const q = queryDb(db);
  const row = await q.get(q.k.selectFrom("merge_batches").select("build_state").where("repo", "=", repo).where("commit_sha", "=", sha)
    .where("build_state", "in", ["passed", "skipped"]).limit(1));
  return !!row;
}

/** A PR's newest ejection from a car the train did not find wrong, and the cars that held it since (risk.ts failedInCar). */
export type CarHistory = {
  ejection: { head: string; car: number; at: string } | null;
  /** Cars created at or after the ejection that held the PR: its head in each, and whether the car's run ended green. */
  cars: { car: number; head: string; createdAt: string; green: boolean }[];
};

/**
 * What the merge train's risk read needs of PRs `numbers` of `repo` from stored rows: each PR's car history (the newest ejection with
 * a car whose outcome is not `wrong`, the cars that held it from then on with their state, build state and runs), and the head
 * repository and maintainer-edit flag of its mirror row. `green(runs)` judges a car's recorded runs (status.ts runsGreen). 4 statements.
 */
export async function loadQueueRiskRows(db: Db, repo: string, numbers: readonly number[], green: (runs: CarRun[]) => boolean): Promise<{
  history: Map<number, CarHistory>; heads: Map<number, { headRepo: string | null; maintainerCanModify: boolean | null }>;
}> {
  const history = new Map<number, CarHistory>();
  const heads = new Map<number, { headRepo: string | null; maintainerCanModify: boolean | null }>();
  if (!numbers.length) return { history, heads };
  const q = queryDb(db);
  const nums = [...new Set(numbers)];
  const [ejections, items] = await Promise.all([
    q.all(q.k.selectFrom("merge_ejections").select(["number", "head", "batch_id", "at"]).where("repo", "=", repo).where(kx.inList(db, "number", nums, "bigint"))
      .where("batch_id", "is not", null).where((eb) => eb.or([eb("outcome", "is", null), eb("outcome", "<>", "wrong")])).orderBy("at").orderBy("id"), { label: "merge.riskEjections" }),
    q.all(q.k.selectFrom("items").select(["number", "head_repo", "maintainer_can_modify"]).where("repo", "=", repo).where(kx.inList(db, "number", nums, "bigint")), { label: "merge.riskItems" }),
  ]);
  for (const i of items) heads.set(Number(i.number), { headRepo: i.head_repo, maintainerCanModify: i.maintainer_can_modify === null ? null : !!Number(i.maintainer_can_modify) });
  // Oldest first: the newest ejection of each PR stays.
  const newest = new Map<number, { head: string; car: number; at: string }>();
  for (const e of ejections) newest.set(Number(e.number), { head: e.head, car: Number(e.batch_id), at: e.at });
  for (const n of nums) history.set(n, { ejection: newest.get(n) ?? null, cars: [] });
  if (!newest.size) return { history, heads };
  const since = [...newest.values()].reduce((a, e) => (e.at < a ? e.at : a), [...newest.values()][0]!.at);
  const cars = await q.all(q.k.selectFrom("merge_batch_prs as bp").innerJoin("merge_batches as b", "b.id", "bp.batch_id")
    .select(["bp.number", "bp.head_oid", "b.id", "b.state", "b.build_state", "b.first_failed_at", "b.created_at"])
    .where("bp.repo", "=", repo).where(kx.inList(db, "bp.number", [...newest.keys()], "bigint")).where("b.created_at", ">=", since).orderBy("b.id"), { label: "merge.riskCars" });
  const ids = [...new Set(cars.map((c) => Number(c.id)))];
  const runs = new Map<number, CarRun[]>();
  if (ids.length) {
    const rows = await q.all(q.k.selectFrom("merge_car_runs").select(["batch_id", "run_id", "workflow", "created_at", "started_at", "completed_at", "conclusion", "cancelled"])
      .where(kx.inList(db, "batch_id", ids, "bigint")), { label: "merge.riskRuns" });
    for (const r of rows) {
      const list = runs.get(Number(r.batch_id)) ?? [];
      list.push({ runId: Number(r.run_id), workflow: r.workflow, createdAt: r.created_at, startedAt: r.started_at, completedAt: r.completed_at, conclusion: r.conclusion, cancelled: !!Number(r.cancelled) });
      runs.set(Number(r.batch_id), list);
    }
  }
  for (const c of cars) {
    const n = Number(c.number), e = newest.get(n);
    if (!e || c.created_at < e.at) continue;
    // As carPhase reads it: a car that failed (a CI failure recorded, or a failed build) is not green whatever its runs say.
    const failed = c.first_failed_at !== null || c.build_state === "failed";
    const ok = c.state === "merged" || (!failed && (c.build_state === "passed" || c.build_state === "skipped" || green(runs.get(Number(c.id)) ?? [])));
    history.get(n)!.cars.push({ car: Number(c.id), head: c.head_oid, createdAt: c.created_at, green: ok });
  }
  return { history, heads };
}
