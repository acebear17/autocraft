// The conflict resolutions and branch refusals that update, conflict and ci-fix tasks of an older release kept in their results
// (`resolution`, `forkWorkflows`, `pushDenied`) are copied into `resolutions` and `landing_refusals`, so a PR already on its way
// through a merge batch keeps its resolution and its landing. It runs at every open (src/db/open.ts) from the last mark on, so the
// rows an older pod writes during a rollout are caught too; each row is keyed by its task, so a second copy changes nothing.
import type { Db } from "./index.ts";
import { queryDb } from "./query-db.ts";
import { atomically, retryRows } from "./rows.ts";

/** settings key: every task with an id up to it had ended when the records were last copied. */
export const LANDING_RECORDS_MARK = "landing_records_through";

/** The task kinds whose results carry landing records. */
const LANDING_KINDS = ["update", "conflict", "ci-fix"];

type Old = { summary?: string; forkWorkflows?: string[]; pushDenied?: string; resolution?: { commit: string | null; base?: string; remote?: string; branch?: string } };

const parse = (text: string | null): Old | null => {
  try { return text ? JSON.parse(text) as Old : null; } catch { return null; }
};

/**
 * Copies the records of finished tasks past the mark, oldest first, and moves the mark up to the oldest live task of a kind that
 * carries them (or the newest task): a live task of another kind never holds it back, which would copy the same records again at
 * every open. A resolution is keyed by its task; a refusal at a head is replaced only by one of a later task. Returns how many tasks it
 * read records from.
 * The mark needs no stream lock on task inserts although item writes insert tasks alongside each other (writer-lock domains), so a
 * task can commit after one with a larger id: the records it copies come only from older releases, whose writes take the writer
 * lock exclusive, so such a task commits before any task with a larger id is inserted. This release records its landings itself.
 */
export async function copyLandingRecords(db: Db): Promise<number> {
  const q = queryDb(db);
  const mark = Number((await q.get(q.k.selectFrom("settings").select("value").where("key", "=", LANDING_RECORDS_MARK)))?.value ?? 0) || 0;
  const [rows, live, newest] = await Promise.all([
    q.all(q.k.selectFrom("tasks").select(["id", "repo", "number", "head_at_start", "result", "ended_at", "created_at"])
      .where("id", ">", mark).where("kind", "in", LANDING_KINDS).where("state", "=", "done").where("head_at_start", "is not", null)
      .where((eb) => eb.or([eb("result", "like", '%"resolution"%'), eb("result", "like", '%"forkWorkflows"%'), eb("result", "like", '%"pushDenied"%')]))
      .orderBy("id")),
    q.get(q.k.selectFrom("tasks").select((eb) => eb.fn.min("id").as("id")).where("id", ">", mark).where("kind", "in", LANDING_KINDS).where("state", "in", ["queued", "running"])),
    q.get(q.k.selectFrom("tasks").select((eb) => eb.fn.max("id").as("id"))),
  ]);
  const through = live?.id != null ? Number(live.id) - 1 : Number(newest?.id ?? mark);
  if (!rows.length && through <= mark) return 0;
  let read = 0;
  // Every process runs this at its open: a row write, so opening never waits for the writer lock. Each record is keyed by its task
  // (a refusal replaced only by a later task's) and the mark is a value computed before the write, so two copies at once write the
  // same rows; a mark one of them moves back is moved up again by the next open.
  await retryRows(db, () => atomically(db, rows.length ? 2 : 1, async () => {
    read = 0;
    for (const r of rows) {
      const res = parse(r.result as string | null);
      if (!res) continue;
      const at = (r.ended_at as string | null) ?? (r.created_at as string), taskId = Number(r.id);
      const item = { repo: r.repo as string, number: Number(r.number), head: r.head_at_start as string };
      if (res.resolution?.base) {
        await q.run(q.k.insertInto("main.resolutions").values({
          ...item, base: res.resolution.base, commit_sha: res.resolution.commit ?? null, remote: res.resolution.remote ?? null, branch: res.resolution.branch ?? null, task_id: taskId, at,
        }).onConflict((oc) => oc.column("task_id").doNothing()));
      }
      const refusal = res.forkWorkflows?.length ? { why: "fork-workflows", detail: res.summary ?? res.forkWorkflows.join(", ") }
        : res.pushDenied ? { why: "push-denied", detail: res.pushDenied } : null;
      if (refusal) {
        await q.run(q.k.insertInto("main.landing_refusals").values({ ...item, ...refusal, task_id: taskId, at })
          .onConflict((oc) => oc.columns(["repo", "number", "head"]).doUpdateSet({ why: refusal.why, detail: refusal.detail, task_id: taskId, at })
            .where((eb) => eb.or([eb("main.landing_refusals.task_id", "is", null), eb("main.landing_refusals.task_id", "<", taskId)]))));
      }
      read++;
    }
    if (through > mark) {
      await q.run(q.k.insertInto("main.settings").values({ key: LANDING_RECORDS_MARK, value: String(through) })
        .onConflict((oc) => oc.column("key").doUpdateSet({ value: String(through) })));
    }
  }));
  return read;
}
