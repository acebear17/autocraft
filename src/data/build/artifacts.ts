// Artifacts and logs (`build_artifacts`, `build_task_logs`) (package build-a).
import type { Db } from "../../db/index.ts";
import * as kx from "../../db/kx.ts";
import { atomically, retryRows } from "../../db/rows.ts";
import { queryDb } from "../../db/query-db.ts";
import { byteLen, idsIn, lastLogSteps } from "./rows.ts";
import type { ArtifactRow, IdSource, LogTail } from "./types.ts";

/** Artifact rows per task by name, optionally only some names or one content type. 1 statement. */
export async function loadArtifacts(db: Db, taskIds: IdSource, opt?: { names?: string[]; contentType?: string }): Promise<Map<number, ArtifactRow[]>> {
  if (Array.isArray(taskIds) && taskIds.length === 0) return new Map();
  if (opt?.names && opt.names.length === 0) return new Map();
  const q = queryDb(db);
  const rows = await q.all(q.k.selectFrom("build_artifacts as a").select(["a.task_id", "a.name", "a.bytes", "a.content_type", "a.file"])
    .where((eb) => idsIn(db, eb, "a.task_id", taskIds))
    .$if(!!opt?.names, (s) => s.where(kx.inList(db, "a.name", opt!.names!)))
    .$if(!!opt?.contentType, (s) => s.where("a.content_type", "=", opt!.contentType!))
    .orderBy("a.task_id").orderBy("a.name"), { label: "build.loadArtifacts" });
  const out = new Map<number, ArtifactRow[]>();
  for (const r of rows) (out.get(r.task_id) ?? out.set(r.task_id, []).get(r.task_id)!).push({ taskId: r.task_id, name: r.name, bytes: r.bytes, contentType: r.content_type, file: r.file });
  return out;
}

/** Stored file names per `taskId/name` key. 1 statement. */
export async function loadArtifactFiles(db: Db, keys: { taskId: number; name: string }[]): Promise<Map<string, string>> {
  if (keys.length === 0) return new Map();
  const q = queryDb(db);
  const want = kx.valuesTable(db, keys.map((k) => ({ id: k.taskId, name: k.name })), { id: "bigint", name: "text" }, "w");
  const rows = await q.all(q.k.selectFrom("build_artifacts as a").innerJoin(want, (j) => j.onRef("w.id", "=", "a.task_id").onRef("w.name", "=", "a.name")).select(["a.task_id", "a.name", "a.file"]), { label: "build.loadArtifactFiles" });
  return new Map(rows.map((r) => [`${r.task_id}/${r.name}`, r.file]));
}

/** The states a task takes artifacts and log lines in. */
const OPEN = ["claimed", "running"];

/**
 * Postgres, inside a write: locks the rows of tasks `ids`, in id order, until the transaction ends. A write that removes a task's
 * logs or artifacts takes it first, as the row writes that add them do, so an upload or a log append in flight commits before
 * the removal and one after it finds the task's new state.
 */
export async function lockTaskRows(db: Db, ids: readonly number[]): Promise<void> {
  if (db.dialect !== "postgres" || !ids.length) return;
  const q = queryDb(db);
  for (const part of kx.chunks([...ids].sort((x, y) => x - y))) await q.all(q.k.selectFrom("build_tasks").select("id").where(kx.inList(db, "id", part, "bigint")).orderBy("id").forUpdate());
}

/**
 * One transaction: the limits are checked against the task's `artifact_bytes`, its artifact count and the row it replaces (one
 * read), then the row is upserted and `artifact_bytes` follows. A task that is not claimed or running takes none. Sniffing and
 * the file move stay in feature code. 4 statements.
 */
export async function addArtifact(db: Db, a: { taskId: number; name: string; bytes: number; contentType: string; file: string }, limits: { maxCount: number; maxBytes: number }): Promise<{ ok: true } | { refused: "count" | "size" | "missing" | "ended" }> {
  const q = queryDb(db);
  // A row write: the task's row is locked first and held to the commit, so the uploads of one task check its limits one after
  // another; the limits are read in a statement of their own, after the lock, so they include an upload that committed meanwhile.
  return await retryRows(db, () => atomically(db, 4, async () => {
    await lockTaskRows(db, [a.taskId]);
    const t = await q.get(q.k.selectFrom("build_tasks as t").select((eb) => [
      "t.artifact_bytes", "t.state",
      eb.selectFrom("build_artifacts as c").select((c) => c.fn.countAll<number>().as("n")).whereRef("c.task_id", "=", "t.id").as("count"),
      eb.selectFrom("build_artifacts as o").select("o.bytes").whereRef("o.task_id", "=", "t.id").where("o.name", "=", a.name).as("old"),
    ]).where("t.id", "=", a.taskId));
    if (!t) return { refused: "missing" as const };
    if (!OPEN.includes(t.state)) return { refused: "ended" as const };
    const old = t.old === null || t.old === undefined ? null : Number(t.old);
    if (old === null && Number(t.count) >= limits.maxCount) return { refused: "count" as const };
    if (Number(t.artifact_bytes) - (old ?? 0) + a.bytes > limits.maxBytes) return { refused: "size" as const };
    await q.run(q.k.insertInto("build_artifacts").values({ task_id: a.taskId, name: a.name, bytes: a.bytes, content_type: a.contentType, file: a.file })
      .onConflict((oc) => oc.columns(["task_id", "name"]).doUpdateSet(kx.excluded(["bytes", "content_type", "file"]))));
    await q.run(q.k.updateTable("build_tasks").set((eb) => ({ artifact_bytes: eb(eb("artifact_bytes", "-", old ?? 0), "+", a.bytes) })).where("id", "=", a.taskId));
    return { ok: true as const };
  }));
}

/**
 * Deletes the artifact rows of tasks and zeroes `artifact_bytes`, the tasks' rows locked first (lockTaskRows); returns the ids so
 * the caller removes the directories after the commit. 3 statements.
 */
export async function removeArtifactRows(db: Db, taskIds: number[]): Promise<number[]> {
  if (taskIds.length === 0) return [];
  const q = queryDb(db);
  await db.write(async () => {
    await lockTaskRows(db, taskIds);
    await q.run(q.k.deleteFrom("build_artifacts").where(kx.inList(db, "task_id", taskIds, "bigint")));
    await q.run(q.k.updateTable("build_tasks").set({ artifact_bytes: 0 }).where(kx.inList(db, "id", taskIds, "bigint")));
  });
  return [...taskIds];
}

/**
 * The newest chunks of each task's log whose bytes before them are under `maxBytes` (a windowed running sum, so only the tail is
 * read), at most `maxChunks`, of the step named in `tasks` when given; the text is cut to the last `maxBytes` bytes. `bytes` is the
 * whole log's size. 2 statements in one wave.
 */
export async function loadLogTails(db: Db, tasks: { id: number; step?: string }[], o: { maxBytes: number; maxChunks?: number }): Promise<Map<number, LogTail>> {
  const by = await loadStepTails(db, tasks, o);
  return new Map(tasks.flatMap((t) => { const tail = by.get(logTailKey(t.id, t.step)); return tail ? [[t.id, tail] as const] : []; }));
}

/** The key of a task's tail in loadStepTails: its id and the step asked for (none: the whole log). */
export const logTailKey = (id: number, step?: string | null): string => `${id}\u0000${step ?? ""}`;

/** loadLogTails where one task may be asked for several steps' tails: each tail by logTailKey. 2 statements in one wave. */
export async function loadStepTails(db: Db, tasks: { id: number; step?: string }[], o: { maxBytes: number; maxChunks?: number }): Promise<Map<string, LogTail>> {
  if (tasks.length === 0) return new Map();
  const q = queryDb(db);
  const want = kx.valuesTable(db, tasks.map((t) => ({ id: t.id, step: t.step ?? null })), { id: "bigint", step: "text" }, "w");
  const [chunks, sizes] = await db.together(async () => await Promise.all([
    q.all(q.k.selectFrom((eb) => eb.selectFrom("build_task_logs as l").innerJoin(want, (j) => j.onRef("w.id", "=", "l.task_id").on((e) => e.or([e("w.step", "is", null), e("w.step", "=", e.ref("l.step"))])))
      .select((e) => ["l.task_id", "l.seq", "l.chunk", "l.step", "w.step as want", byteLen(db, "l.chunk").as("len"),
        e.fn.sum(byteLen(db, "l.chunk")).over((w) => w.partitionBy(["l.task_id", "w.step"]).orderBy("l.seq", "desc")).as("cum"),
        e.fn.agg<number>("row_number").over((w) => w.partitionBy(["l.task_id", "w.step"]).orderBy("l.seq", "desc")).as("rn")]).as("s"))
      .select(["s.task_id", "s.seq", "s.chunk", "s.step", "s.want"]).where((e) => e.and([e(e("s.cum", "-", e.ref("s.len")), "<", o.maxBytes), ...(o.maxChunks ? [e("s.rn", "<=", o.maxChunks)] : [])]))
      .orderBy("s.task_id").orderBy("s.seq", "desc"), { label: "build.loadLogTails" }),
    q.all(q.k.selectFrom("build_tasks").select(["id", "log_bytes"]).where(kx.inList(db, "id", [...new Set(tasks.map((t) => t.id))], "bigint")), { label: "build.loadLogTails" }),
  ]));
  const parts = new Map<string, string[]>(), newest = new Map<string, string>();
  // Chunks come newest first per task.
  for (const c of chunks) {
    const k = logTailKey(Number(c.task_id), c.want);
    if (!newest.has(k)) newest.set(k, c.step);
    (parts.get(k) ?? parts.set(k, []).get(k)!).push(c.chunk);
  }
  const bytes = new Map(sizes.map((s) => [Number(s.id), s.log_bytes]));
  const out = new Map<string, LogTail>();
  for (const t of tasks) {
    const size = bytes.get(t.id);
    if (size === undefined) continue;
    const k = logTailKey(t.id, t.step);
    const joined = [...(parts.get(k) ?? [])].reverse().join("");
    const len = Buffer.byteLength(joined);
    const text = len > o.maxBytes ? Buffer.from(joined).subarray(-o.maxBytes).toString("utf8") : joined;
    out.set(k, { text, bytes: size, truncated: size > Buffer.byteLength(text), step: newest.get(k) ?? null });
  }
  return out;
}

/** The step each task's newest chunk is on (live board). 1 statement. */
export async function loadLogSteps(db: Db, taskIds: number[]): Promise<Map<number, string>> {
  if (taskIds.length === 0) return new Map();
  return await lastLogSteps(db, taskIds);
}
