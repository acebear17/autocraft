// The end of a build task as a signal. Every write that moves a build task to a terminal state (a worker's or pod's finish,
// a cancel, a queued task no environment can run, a lost task) calls taskEnded after it: this process's waiters wake at once,
// and on Postgres every other process's waiters through NOTIFY. A waiter reads the task again on each wake, so a wake is a
// hint, never the data. The runner's tick also wakes this process's waiters (wakeWaiters), for an end written by another
// process on SQLite, which has no NOTIFY. A job parked on the task (`build:<id>`, src/runner/park.ts) wakes in the same call.
import type { Db } from "../../db/index.ts";
import * as kx from "../../db/kx.ts";
import { queryDb } from "../../db/query-db.ts";
import { wakeJobs, wakeKey } from "../jobs/index.ts";
import { BUILD_CHECK_STEP } from "./types.ts";

export const ENDED_CHANNEL = "build_task_ended";

/** A waiter, called with the id of a task that ended, or null when any may have. */
type Waiter = (id: number | null) => void;
const waiters = new Set<Waiter>();

/**
 * Signals that tasks `ids` ended. Called after the write that ended them; inside a write transaction it waits for the
 * commit (Db.afterCommit), so a try that rolls back and runs again wakes nobody.
 */
export async function taskEnded(db: Db, ids: readonly number[]): Promise<void> {
  if (!ids.length) return;
  if (db.inTransaction("write")) return db.afterCommit(() => taskEnded(db, ids));
  endedHere(ids);
  for (const id of ids) await db.notify(ENDED_CHANNEL, String(id)).catch(() => { /* this process's waiters woke; another process's wake on the runner's tick */ });
  // After the end committed, which a park's look waits for (it reads the task for share): see wakeJobs. A wake lost here is the
  // parked job's `wake_at` backstop.
  await wakeJobs(db, ids.map((id) => wakeKey.build(id))).catch((e: unknown) => console.error(`build: the jobs parked on tasks ${ids.join(", ")} were not woken: ${e instanceof Error ? e.message : String(e)}`));
  await headBuildsEnded(db, ids).catch((e: unknown) => console.error(`build: the end of tasks ${ids.join(", ")} was not sent to the item core: ${e instanceof Error ? e.message : String(e)}`));
}

/**
 * A PR head's own build and test in a repo with no CI is that head's check (design Q5): its end is a `checks-changed` event, so
 * the item core re-plans the PR. The gate's tasks (a patch on the base) are awaited by the gate itself.
 */
async function headBuildsEnded(db: Db, ids: readonly number[]): Promise<void> {
  const q = queryDb(db);
  const rows = await q.all(q.k.selectFrom("build_tasks").select(["repo", "number", "head_sha"]).where(kx.inList(db, "id", [...ids], "bigint"))
    .where("step", "=", BUILD_CHECK_STEP).where("number", "is not", null).where("patch", "is", null), { label: "build.headBuildsEnded" });
  await headBuildsOf(db, rows.map((r) => ({ ...r, step: BUILD_CHECK_STEP, patch: null })));
}

/**
 * The part of taskEnded a write that ended tasks and sent their notifications and job wakes itself leaves to this process: its own
 * waiters, and the item core's event for each head build among `rows` (the ended tasks as the write returned them). Logs a failed
 * event, as taskEnded does.
 */
export async function endedByWrite(db: Db, rows: readonly { id: number; repo: string; number: number | null; head_sha: string; step: string; patch: string | null }[]): Promise<void> {
  if (!rows.length) return;
  if (db.inTransaction("write")) return db.afterCommit(() => endedByWrite(db, rows));
  endedHere(rows.map((r) => r.id));
  await headBuildsOf(db, rows).catch((e: unknown) => console.error(`build: the end of tasks ${rows.map((r) => r.id).join(", ")} was not sent to the item core: ${e instanceof Error ? e.message : String(e)}`));
}

/** Wakes this process's waiters on tasks `ids`, after the current turn, so a waiter that reads a task at once sees the write that ended it. */
function endedHere(ids: readonly number[]): void {
  setImmediate(() => { for (const id of ids) for (const w of [...waiters]) w(id); });
}

/** headBuildsEnded over tasks already read: the head builds among them (step, number, no patch) are `checks-changed` events. */
async function headBuildsOf(db: Db, all: readonly { repo: string; number: number | null; head_sha: string; step: string; patch: string | null }[]): Promise<void> {
  const rows = all.filter((r) => r.step === BUILD_CHECK_STEP && r.number !== null && r.patch === null);
  if (!rows.length) return;
  // Loaded here: the item core sits above the build data, and a static import would make this module load the whole core.
  const { emit } = await import("../../item/events.ts");
  const at = new Date().toISOString();
  await emit(db, ...rows.map((r) => ({ kind: "checks-changed" as const, item: { repo: r.repo, number: Number(r.number) }, at, head: r.head_sha })));
}

/** Wakes every waiter of this process to read its task again. */
export function wakeWaiters(): void {
  for (const w of [...waiters]) w(null);
}

/** Calls `fn` on each end signal until the returned function is called. */
export function onTaskEnded(db: Db, fn: Waiter): () => void {
  waiters.add(fn);
  const sub = db.listen(ENDED_CHANNEL, (p) => {
    const id = p === null ? null : Number(p);
    fn(id !== null && Number.isInteger(id) ? id : null);
  });
  return () => {
    waiters.delete(fn);
    sub?.off();
  };
}
