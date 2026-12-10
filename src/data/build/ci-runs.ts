// AutoCraft CI runs (`ci_runs`): one run of a repo's CI on one head (a PR's, or the default branch's as number 0), its build
// task and the check run posted for it (src/autoci). Also the full log of a task, which the run's public log page serves.
import type { Db } from "../../db/index.ts";
import * as kx from "../../db/kx.ts";
import { queryDb } from "../../db/query-db.ts";
import { retryRows } from "../../db/rows.ts";
import { parallelRuns } from "../../build/pods.ts"; // value import of a pure function, only called inside loadCiStop
import { loadLogTails } from "./artifacts.ts";
import { byteLen } from "./rows.ts";
import { loadTasks } from "./tasks-load.ts";

/** `neutral`: the head is not run any more for a reason other than a newer head; `timed_out`: the build could not run (lost pod, no room, a timeout or out of memory), which reads as transient. */
export type CiConclusion = "success" | "failure" | "cancelled" | "neutral" | "timed_out";
export type CiPosted = "in_progress" | "completed" | "skipped";
export type CiRunRow = {
  id: number; repo: string; number: number; head: string; taskId: number | null; attempts: number; state: "active" | "ended";
  conclusion: CiConclusion | null; summary: string | null; superseded: boolean; checkId: string | null; posted: CiPosted | null; postedBytes: number; postedTitle: string | null; postedAt: string | null;
  createdAt: string; endedAt: string | null;
};

const COLS = ["id", "repo", "number", "head", "task_id", "attempts", "state", "conclusion", "summary", "superseded", "check_id", "posted", "posted_bytes", "posted_title", "posted_at", "created_at", "ended_at"] as const;
type Raw = { id: number; repo: string; number: number; head: string; task_id: number | null; attempts: number; state: string; conclusion: string | null; summary: string | null; superseded: number; check_id: string | null; posted: string | null; posted_bytes: number; posted_title: string | null; posted_at: string | null; created_at: string; ended_at: string | null };
const rowOf = (r: Raw): CiRunRow => ({
  id: Number(r.id), repo: r.repo, number: Number(r.number), head: r.head, taskId: r.task_id === null ? null : Number(r.task_id), attempts: Number(r.attempts),
  state: r.state as CiRunRow["state"], conclusion: r.conclusion as CiConclusion | null, summary: r.summary, superseded: Number(r.superseded) === 1, checkId: r.check_id, posted: r.posted as CiPosted | null,
  postedBytes: Number(r.posted_bytes), postedTitle: r.posted_title, postedAt: r.posted_at, createdAt: r.created_at, endedAt: r.ended_at,
});

/** The runs AutoCraft still has to act on: active ones, and ended ones whose end GitHub has not been shown yet. 1 statement. */
export async function loadOpenCiRuns(db: Db): Promise<CiRunRow[]> {
  const q = queryDb(db);
  const rows = await q.all(q.k.selectFrom("ci_runs").select([...COLS])
    .where((eb) => eb.or([eb("state", "=", "active"), eb("posted", "is", null), eb("posted", "=", "in_progress")])).orderBy("id"), { label: "build.loadOpenCiRuns" });
  return rows.map((r) => rowOf(r as Raw));
}

/** The runs at the given heads (repo, number, head), keyed `repo#number@head`. 1 statement per 10,000 heads. */
export async function loadCiRunsAt(db: Db, heads: readonly { repo: string; number: number; head: string }[]): Promise<Map<string, CiRunRow>> {
  const out = new Map<string, CiRunRow>();
  if (!heads.length) return out;
  const q = queryDb(db);
  for (const part of kx.chunks(heads)) ciRunsAtFrom(await q.all(ciRunsAtQuery(db, part), { label: "build.loadCiRunsAt" }), out);
  return out;
}

/** The runs at `heads` (loadCiRunsAt's statement). */
export function ciRunsAtQuery(db: Db, heads: readonly { repo: string; number: number; head: string }[]) {
  const want = kx.valuesTable(db, heads.map((h) => ({ repo: h.repo, number: h.number, head: h.head })), { repo: "text", number: "bigint", head: "text" }, "w");
  return queryDb(db).k.selectFrom("ci_runs as c").innerJoin(want, (j) => j.onRef("w.repo", "=", "c.repo").onRef("w.number", "=", "c.number").onRef("w.head", "=", "c.head"))
    .select(COLS.map((c) => `c.${c}` as const));
}

/** Adds ciRunsAtQuery's rows to `out`, keyed `repo#number@head`. */
export function ciRunsAtFrom(rows: readonly unknown[], out = new Map<string, CiRunRow>()): Map<string, CiRunRow> {
  for (const r of rows) { const row = rowOf(r as Raw); out.set(ciRunKey(row), row); }
  return out;
}

export const ciRunKey = (r: { repo: string; number: number; head: string }): string => `${r.repo}#${r.number}@${r.head}`;

/** One run by id, or null. 1 statement. */
export async function loadCiRun(db: Db, id: number): Promise<CiRunRow | null> {
  const q = queryDb(db);
  const r = await q.get(q.k.selectFrom("ci_runs").select([...COLS]).where("id", "=", id));
  return r ? rowOf(r as Raw) : null;
}

/** The latest run of each of the repo's PRs and of its default branch (number 0), newest first. 1 statement. */
export async function loadLatestCiRuns(db: Db, repo: string, numbers: readonly number[]): Promise<Map<number, CiRunRow>> {
  const out = new Map<number, CiRunRow>();
  if (!numbers.length) return out;
  const q = queryDb(db);
  const rows = await q.all(q.k.selectFrom("ci_runs").select([...COLS]).where("repo", "=", repo).where(kx.inList(db, "number", [...numbers], "bigint")).orderBy("id", "desc"));
  for (const r of rows) { const row = rowOf(r as Raw); if (!out.has(row.number)) out.set(row.number, row); }
  return out;
}

/** When the repo's default branch last had a run that completed (success, failure or could not run), or null. 1 statement. */
export async function lastCompletedMainRun(db: Db, repos: readonly string[]): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  if (!repos.length) return out;
  const q = queryDb(db);
  const rows = await q.all(q.k.selectFrom("ci_runs").select(["repo", (eb) => eb.fn.max<string>("ended_at").as("at")])
    .where(kx.inList(db, "repo", [...repos])).where("number", "=", 0).where("conclusion", "in", ["success", "failure", "timed_out"]).groupBy("repo"));
  for (const r of rows) if (r.at) out.set(r.repo, r.at);
  return out;
}

/** Inserts a run, active and with nothing posted; returns its id. A run already at that head is left as it is (null). 1 statement. */
export async function insertCiRun(db: Db, r: { repo: string; number: number; head: string; taskId: number | null; at: string }): Promise<number | null> {
  const q = queryDb(db);
  const out = await q.all(q.k.insertInto("ci_runs").values({
    repo: r.repo, number: r.number, head: r.head, task_id: r.taskId, attempts: r.taskId === null ? 0 : 1, state: "active", created_at: r.at, posted_bytes: 0,
  }).onConflict((oc) => oc.columns(["repo", "number", "head"]).doNothing()).returning("id"));
  return out[0] ? Number(out[0].id) : null;
}

/**
 * Inserts runs, each active and with nothing posted, keyed `repo#number@head` to their ids. A run already at a head is left as it
 * is and has no id here. 1 statement per batch of rows.
 */
export async function insertCiRuns(db: Db, rows: readonly { repo: string; number: number; head: string; at: string }[]): Promise<Map<string, number>> {
  const out = new Map<string, number>();
  if (!rows.length) return out;
  const q = queryDb(db);
  for (const part of kx.batches([...rows])) {
    const made = await q.all(q.k.insertInto("ci_runs").values(part.map((r) => ({
      repo: r.repo, number: r.number, head: r.head, task_id: null, attempts: 0, state: "active", created_at: r.at, posted_bytes: 0,
    }))).onConflict((oc) => oc.columns(["repo", "number", "head"]).doNothing()).returning(["id", "repo", "number", "head"]));
    for (const m of made) out.set(ciRunKey({ repo: m.repo, number: Number(m.number), head: m.head }), Number(m.id));
  }
  return out;
}

export type CiRunPatch = Partial<Pick<CiRunRow, "taskId" | "attempts" | "state" | "conclusion" | "summary" | "superseded" | "checkId" | "posted" | "postedBytes" | "postedTitle" | "postedAt" | "endedAt">>;

/**
 * Changes one run; with `when`, only while its task and start are still those (a rerun that came in meanwhile is not undone).
 * Returns whether the run changed. 1 statement.
 */
export async function updateCiRun(db: Db, id: number, p: CiRunPatch, when?: Pick<CiRunRow, "taskId" | "createdAt">): Promise<boolean> {
  const set = columnsOf(p);
  if (!Object.keys(set).length) return true;
  const q = queryDb(db);
  let u = q.k.updateTable("ci_runs").set(set).where("id", "=", id);
  if (when) u = u.where("task_id", when.taskId === null ? "is" : "=", when.taskId).where("created_at", "=", when.createdAt);
  return (await q.run(u)).changes > 0;
}

/** A patch as the columns it sets. */
function columnsOf(p: CiRunPatch): Record<string, string | number | null> {
  const set: Record<string, string | number | null> = {};
  if (p.taskId !== undefined) set.task_id = p.taskId;
  if (p.attempts !== undefined) set.attempts = p.attempts;
  if (p.state !== undefined) set.state = p.state;
  if (p.conclusion !== undefined) set.conclusion = p.conclusion;
  if (p.summary !== undefined) set.summary = p.summary;
  if (p.superseded !== undefined) set.superseded = p.superseded ? 1 : 0;
  if (p.checkId !== undefined) set.check_id = p.checkId;
  if (p.posted !== undefined) set.posted = p.posted;
  if (p.postedBytes !== undefined) set.posted_bytes = p.postedBytes;
  if (p.postedTitle !== undefined) set.posted_title = p.postedTitle;
  if (p.postedAt !== undefined) set.posted_at = p.postedAt;
  if (p.endedAt !== undefined) set.ended_at = p.endedAt;
  return set;
}

const BIGINT_COLS: ReadonlySet<string> = new Set(["task_id", "attempts", "superseded", "posted_bytes"]);

/**
 * updateCiRun of many runs, each only while its task and start are those of its `when`: one statement per set of columns the
 * patches set (UPDATE … FROM the patches' rows), all of them in one write. Returns the ids of the runs that changed.
 */
export async function updateCiRuns(db: Db, patches: readonly { id: number; patch: CiRunPatch; when: Pick<CiRunRow, "taskId" | "createdAt"> }[]): Promise<Set<number>> {
  const groups = new Map<string, { cols: string[]; rows: Record<string, string | number | null>[] }>();
  const out = new Set<number>();
  for (const x of patches) {
    const set = columnsOf(x.patch);
    const cols = Object.keys(set);
    if (!cols.length) { out.add(x.id); continue; }
    const key = cols.join(",");
    const g = groups.get(key) ?? groups.set(key, { cols, rows: [] }).get(key)!;
    g.rows.push({ ...set, w_id: x.id, w_task: x.when.taskId, w_created: x.when.createdAt });
  }
  if (!groups.size) return out;
  const q = queryDb(db);
  const one = async (g: { cols: string[]; rows: Record<string, string | number | null>[] }): Promise<number[]> => {
    const types = Object.fromEntries([...g.cols.map((c) => [c, BIGINT_COLS.has(c) ? "bigint" : "text"] as const), ["w_id", "bigint"], ["w_task", "bigint"], ["w_created", "text"]]) as Record<string, kx.ElemType>;
    const ids: number[] = [];
    for (const part of kx.chunks(g.rows)) {
      const v = kx.valuesTable(db, part, types, "v");
      const rows = await q.all((q.k as any).updateTable("ci_runs").from(v)
        .set((eb: any) => Object.fromEntries(g.cols.map((c) => [c, eb.ref(`v.${c}`)])))
        .where((eb: any) => eb.and([
          eb("ci_runs.id", "=", eb.ref("v.w_id")), eb("ci_runs.created_at", "=", eb.ref("v.w_created")),
          eb.or([eb.and([eb("v.w_task", "is", null), eb("ci_runs.task_id", "is", null)]), eb("ci_runs.task_id", "=", eb.ref("v.w_task"))]),
        ]))
        .returning("ci_runs.id"), { label: "build.updateCiRuns" }) as { id: number }[];
      ids.push(...rows.map((r) => Number(r.id)));
    }
    return ids;
  };
  const list = [...groups.values()];
  const changed = list.length === 1 ? await one(list[0]!) : (await retryRows(db, () => db.write(() => Promise.all(list.map(one)), { rows: true, pipeline: true }))).flat();
  for (const id of changed) out.add(id);
  return out;
}

/** A run that ended at a head and is run again there (the head came back): a fresh start with no task and nothing posted. 1 statement. */
export async function restartCiRun(db: Db, id: number, at: string): Promise<void> {
  await restartCiRuns(db, [id], at);
}

/** restartCiRun of many runs. 1 statement per 10,000 runs. */
export async function restartCiRuns(db: Db, ids: readonly number[], at: string): Promise<void> {
  const q = queryDb(db);
  for (const part of kx.chunks([...ids])) {
    await q.run(q.k.updateTable("ci_runs").set({
      task_id: null, attempts: 0, state: "active", conclusion: null, summary: null, superseded: 0, check_id: null, posted: null, posted_bytes: 0, posted_title: null, posted_at: null, created_at: at, ended_at: null,
    }).where(kx.inList(db, "id", part, "bigint")));
  }
}

/**
 * The end of a task's log in order, each step's part under a header line: its newest chunks up to `maxBytes`, the only rows read,
 * cut to `maxBytes` from the end. 1 statement.
 */
export async function loadTaskLog(db: Db, taskId: number, maxBytes: number): Promise<{ text: string; truncated: boolean }> {
  const q = queryDb(db);
  const rows = await q.all(q.k.selectFrom((eb) => eb.selectFrom("build_task_logs as l").where("l.task_id", "=", taskId)
    .select((e) => ["l.seq", "l.step", "l.chunk", byteLen(db, "l.chunk").as("len"),
      e.fn.sum(byteLen(db, "l.chunk")).over((w) => w.orderBy("l.seq", "desc")).as("cum"), e.fn.sum(byteLen(db, "l.chunk")).over().as("total")]).as("s"))
    .select(["s.seq", "s.step", "s.chunk", "s.total"]).where((e) => e(e("s.cum", "-", e.ref("s.len")), "<", maxBytes)).orderBy("s.seq"), { label: "build.loadTaskLog" });
  const parts: string[] = [];
  let step: string | null = null, kept = 0;
  for (const r of rows) {
    if (r.step !== step) { step = r.step; parts.push(`${parts.length ? "\n" : ""}==> ${step || "log"}\n`); }
    parts.push(r.chunk);
    kept += Buffer.byteLength(r.chunk);
  }
  const all = parts.join("");
  const size = Buffer.byteLength(all);
  const cut = rows.length > 0 && Number(rows[0]!.total) > kept;
  return size > maxBytes ? { text: Buffer.from(all).subarray(-maxBytes).toString("utf8"), truncated: true } : { text: all, truncated: cut };
}

/**
 * What a comparison reads of the AutoCraft CI run behind a check (src/mainci/no-new.ts): the run whose check run is `checkId`, else
 * the newest ended run at the head.
 *
 * `stoppedAt`: where its build stopped. For a failure, the first failed step in plan order; when that step is in a parallel run
 * (src/build/pods.ts parallelRuns), the run's last step instead, so the run has one stop whichever of its steps failed (the steps
 * of a parallel run start together, so one that fails does not stop the others; nothing after the run runs). `stoppedRun`: that
 * run's step names, absent outside one, so a stop stored under another step of the run still matches it. Both apply only when
 * every step of the run has a result. When some never ran (a worker that stops at the first failed step, an evicted pod), the
 * stop is the first failed step's own name and `stoppedRun` holds that step alone, so the stop matches no other step of the run.
 * With no failure, `stoppedAt` is the first step that has no result.
 *
 * `failed`: every failed step (a non-zero or missing exit, a timeout or out of memory) in plan order, each with the end of its own
 * log. The steps share `maxBytes`: once it is used up `cut` is set and no further step is read. Null when no ended run with a build
 * is known there. 2 statements (3 when no run carries `checkId`), and 2 per failed step read.
 */
export async function loadCiStop(db: Db, o: { repo: string; head: string; checkId: string | null; maxBytes: number }): Promise<{ stoppedAt: string | null; stoppedRun?: string[]; failed: { step: string; text: string }[]; cut: boolean } | null> {
  const q = queryDb(db);
  const base = () => q.k.selectFrom("ci_runs").select(["task_id"]).where("repo", "=", o.repo).where("state", "=", "ended").where("task_id", "is not", null);
  const run = (o.checkId ? await q.get(base().where("check_id", "=", o.checkId)) : undefined)
    ?? await q.get(base().where("head", "=", o.head).orderBy("id", "desc").limit(1));
  if (!run || run.task_id === null) return null;
  const id = Number(run.task_id);
  const task = (await loadTasks(db, [id])).get(id);
  if (!task) return null;
  const at = (step: string): number => { const i = task.plan.findIndex((p) => p.name === step); return i < 0 ? task.plan.length : i; };
  const bad = task.results.filter((x) => x.exitCode !== 0 || x.timedOut || x.oomKilled).sort((a, b) => at(a.step) - at(b.step));
  const done = new Set(task.results.map((x) => x.step));
  const first = bad[0];
  const runSteps = first ? parallelRuns(task.plan).find((r) => r.includes(at(first.step)))?.map((i) => task.plan[i]!.name) : undefined;
  const stoppedRun = runSteps?.every((s) => done.has(s)) ? runSteps : first && runSteps ? [first.step] : undefined;
  const stoppedAt = stoppedRun?.at(-1) ?? first?.step ?? task.plan.find((p) => !done.has(p.name))?.name ?? null;
  const failed: { step: string; text: string }[] = [];
  let left = o.maxBytes, cut = false;
  for (const b of bad) {
    const text = (await loadLogTails(db, [{ id, step: b.step }], { maxBytes: left })).get(id)?.text ?? "";
    failed.push({ step: b.step, text });
    const size = Buffer.byteLength(text);
    if (size >= left) { cut = true; break; }
    left -= size;
  }
  return { stoppedAt, ...(stoppedRun && { stoppedRun }), failed, cut };
}

/** Superseded runs (their head is not run any more) are kept this long after they ended. */
export const CI_RUN_SUPERSEDED_KEEP_MS = 30 * 24 * 3600_000;

/** Deletes the runs that were superseded and ended over CI_RUN_SUPERSEDED_KEEP_MS ago; returns how many. 1 statement. */
export async function pruneCiRuns(db: Db, nowMs: number): Promise<number> {
  const q = queryDb(db);
  const before = new Date(nowMs - CI_RUN_SUPERSEDED_KEEP_MS).toISOString();
  return (await q.run(q.k.deleteFrom("ci_runs").where("superseded", "=", 1).where("state", "=", "ended").where("ended_at", "<", before))).changes;
}

const DENIED = { kind: "mark", step: "ci-check-denied" } as const;

/** Marks, once per repo, when GitHub first refused a write of the repo's AutoCraft CI check for the app's missing Checks permission. 1 statement. */
export async function saveCiCheckDenied(db: Db, repo: string, at: string): Promise<void> {
  const q = queryDb(db);
  await q.run(q.k.insertInto("lane_state").values({ ...DENIED, repo, value: at, job_id: null, at }).onConflict((oc) => oc.columns(["kind", "step", "repo"]).doNothing()));
}

/** Clears the repos' marks: a write of their check went through. 1 statement. */
export async function clearCiCheckDenied(db: Db, repos: string | readonly string[]): Promise<void> {
  const list = typeof repos === "string" ? [repos] : [...new Set(repos)];
  if (!list.length) return;
  const q = queryDb(db);
  await q.run(q.k.deleteFrom("lane_state").where("kind", "=", DENIED.kind).where("step", "=", DENIED.step).where(kx.inList(db, "repo", list)));
}

/** The repos where GitHub refuses the AutoCraft CI check's writes for the app's missing Checks permission, with since when, oldest first. 1 statement. */
export async function ciCheckDenied(db: Db): Promise<{ repo: string; since: string }[]> {
  const q = queryDb(db);
  const rows = await q.all(q.k.selectFrom("lane_state").select(["repo", "value"]).where("kind", "=", DENIED.kind).where("step", "=", DENIED.step).orderBy("value"));
  return rows.map((r) => ({ repo: r.repo, since: r.value ?? "" }));
}
