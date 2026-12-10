// Pointers to stored model-call transcripts (agent_run_transcripts); the objects themselves are in the transcript store (src/transcripts).
// A running call's live events (live_transcript_chunks) stay in the database until its stored transcript replaces them.
import type { Db } from "../../db/index.ts";
import { queryDb } from "../../db/query-db.ts";
import { atomically, retryRows } from "../../db/rows.ts";

/**
 * How long one try of a transcript write waits for a row lock: with retryRows' three tries a write holds a connection for
 * about 15 s at most.
 */
const TRANSCRIPT_LOCK_MS = 5_000;
/** The run's row, locked so a run's transcript writes run one at a time (Postgres; SQLite writes one at a time anyway). */
const lockRun = async (db: Db, runId: number): Promise<void> => {
  const q = queryDb(db);
  if (db.dialect === "postgres") await q.get(q.k.selectFrom("main.agent_runs").select("id").where("id", "=", runId).forNoKeyUpdate());
};

export type TranscriptRow = {
  id: number; runId: number; callId: number | null; attempt: number; outcome: "done" | "failed" | "refused"; store: "local" | "s3"; bucket: string | null;
  objectKey: string; bytes: number; rawBytes: number; sha256: string; lines: number; toolCount: number; lastTool: string | null; createdAt: string;
};
export type NewTranscript = Omit<TranscriptRow, "id">;

type Raw = {
  id: number; run_id: number; call_id: number | null; attempt: number; outcome: string; store: string; bucket: string | null; object_key: string;
  bytes: number; raw_bytes: number; sha256: string; lines: number; tool_count: number; last_tool: string | null; created_at: string;
};
const COLS = ["id", "run_id", "call_id", "attempt", "outcome", "store", "bucket", "object_key", "bytes", "raw_bytes", "sha256", "lines", "tool_count", "last_tool", "created_at"] as const;
const toRow = (r: Raw): TranscriptRow => ({
  id: Number(r.id), runId: Number(r.run_id), callId: r.call_id === null ? null : Number(r.call_id), attempt: Number(r.attempt), outcome: r.outcome as TranscriptRow["outcome"],
  store: r.store === "s3" ? "s3" : "local", bucket: r.bucket, objectKey: r.object_key, bytes: Number(r.bytes), rawBytes: Number(r.raw_bytes), sha256: r.sha256,
  lines: Number(r.lines), toolCount: Number(r.tool_count), lastTool: r.last_tool, createdAt: r.created_at,
});

/**
 * Records one stored transcript, which replaces the run's live events: 2 statements (3 on Postgres), taking only row
 * locks (a new row, and the run's own chunks), tried again after a lock wait that ran out. The run's row is locked first,
 * as appendLiveChunk does, so no batch of live events lands after the delete.
 */
export async function insertTranscript(db: Db, t: NewTranscript): Promise<void> {
  const q = queryDb(db);
  await retryRows(db, () => atomically(db, 2, async () => {
    await lockRun(db, t.runId);
    await q.run(q.k.insertInto("main.agent_run_transcripts").values({
      run_id: t.runId, call_id: t.callId, attempt: t.attempt, outcome: t.outcome, store: t.store, bucket: t.bucket, object_key: t.objectKey, bytes: t.bytes,
      raw_bytes: t.rawBytes, sha256: t.sha256, lines: t.lines, tool_count: t.toolCount, last_tool: t.lastTool, created_at: t.createdAt,
    }));
    await q.run(q.k.deleteFrom("main.live_transcript_chunks").where("run_id", "=", t.runId));
  }, { lockTimeoutMs: TRANSCRIPT_LOCK_MS }));
}

/** One batch of a running call's live events, as sent: its id (the read cursor), its lines (JSONL), how many events it holds and how many were left out before it. */
export type LiveChunk = { id: number; lines: string; events: number; omitted: number };

/**
 * Appends one batch of live events to a run, while the run holds less than `capBytes` bytes (UTF-8) of them; past that only
 * the count is kept (the batch's events count as left out); nothing once the run has a stored transcript. 3 statements (4
 * on Postgres), taking only row locks and tried again after a lock wait that ran out. The run's row is locked first, so a
 * run's batches commit in id order and a reader's cursor (loadLiveChunks) skips none, its size check sees every earlier
 * batch, and none is kept after the stored transcript.
 */
export async function appendLiveChunk(db: Db, c: { runId: number; callId: number; lines: string[]; omitted: number; atMs: number }, capBytes: number): Promise<void> {
  const q = queryDb(db);
  const text = c.lines.join("\n");
  const bytes = Buffer.byteLength(text, "utf8");
  await retryRows(db, () => atomically(db, 3, async () => {
    await lockRun(db, c.runId);
    // A batch that comes after the stored transcript (a late send) is not kept: the transcript has replaced the live events.
    if (await q.get(q.k.selectFrom("main.agent_run_transcripts").select("id").where("run_id", "=", c.runId).limit(1))) return;
    const used = Number((await q.get(q.k.selectFrom("main.live_transcript_chunks").select((eb) => eb.fn.sum<number>("bytes").as("n")).where("run_id", "=", c.runId)))?.n ?? 0);
    const fits = used + bytes <= capBytes;
    await q.run(q.k.insertInto("main.live_transcript_chunks").values({
      run_id: c.runId, call_id: c.callId, lines: fits ? text : "", events: fits ? c.lines.length : 0, omitted: c.omitted + (fits ? 0 : c.lines.length), bytes: fits ? bytes : 0, at_ms: c.atMs,
    }));
  }, { lockTimeoutMs: TRANSCRIPT_LOCK_MS }));
}

/** A run's live events after the batch `after` (0: from the start), in the order they came, at most `limit` batches: 1 statement. */
export async function loadLiveChunks(db: Db, runId: number, after = 0, limit = 1000): Promise<LiveChunk[]> {
  const q = queryDb(db);
  const rows = await q.all(q.k.selectFrom("main.live_transcript_chunks").select(["id", "lines", "events", "omitted"]).where("run_id", "=", runId).where("id", ">", after).orderBy("id").limit(limit));
  return rows.map((r) => ({ id: Number(r.id), lines: String(r.lines), events: Number(r.events), omitted: Number(r.omitted) }));
}

/**
 * Drops live events sent before `beforeMs`, and with `endedBefore` (ISO) those of runs that ended before it: 1 or 2 statements, a
 * row write: it removes old rows only, which no other write needs to stand still (an append locks its run's row and inserts).
 */
export async function pruneLiveChunks(db: Db, beforeMs: number, endedBefore: string | null): Promise<void> {
  const q = queryDb(db);
  await retryRows(db, () => atomically(db, endedBefore === null ? 1 : 2, async () => {
    await q.run(q.k.deleteFrom("main.live_transcript_chunks").where("at_ms", "<", beforeMs));
    if (endedBefore !== null) await q.run(q.k.deleteFrom("main.live_transcript_chunks").where("run_id", "in", q.k.selectFrom("main.agent_runs").select("id")
      .where("id", "in", q.k.selectFrom("main.live_transcript_chunks").select("run_id")).where("ended_at", "is not", null).where("ended_at", "<", endedBefore)));
  }));
}

/** The transcripts of a run, oldest first: 1 statement. */
export async function loadRunTranscripts(db: Db, runId: number): Promise<TranscriptRow[]> {
  const q = queryDb(db);
  return (await q.all(q.k.selectFrom("main.agent_run_transcripts").select([...COLS]).where("run_id", "=", runId).orderBy("id"))).map((r) => toRow(r as Raw));
}

/** One transcript of a run, or null: 1 statement. */
export async function loadTranscript(db: Db, runId: number, id: number): Promise<TranscriptRow | null> {
  const q = queryDb(db);
  const r = await q.get(q.k.selectFrom("main.agent_run_transcripts").select([...COLS]).where("id", "=", id).where("run_id", "=", runId));
  return r ? toRow(r as Raw) : null;
}

/** A transcript a Task Runner may still send for an attempt it submitted (transcript_waits). */
export type TranscriptWait = { runId: number; callId: number; attempt: number; outcome: "done" | "failed" | "refused"; root: string | null };

/**
 * Records that the attempt behind `secretHash` may send its transcript until `untilMs`, and drops the waits that ran out: 2
 * statements, taking only row locks (an upsert by key, and expired rows nobody reads), tried again after a lock wait that ran out.
 */
export async function addTranscriptWait(db: Db, secretHash: string, w: TranscriptWait, untilMs: number, now: number): Promise<void> {
  const q = queryDb(db);
  await retryRows(db, () => atomically(db, 2, async () => {
    await q.run(q.k.deleteFrom("main.transcript_waits").where("until_ms", "<", now));
    await q.run(q.k.insertInto("main.transcript_waits").values({ secret_hash: secretHash, run_id: w.runId, call_id: w.callId, attempt: w.attempt, outcome: w.outcome, root: w.root, until_ms: untilMs })
      .onConflict((oc) => oc.column("secret_hash").doUpdateSet({ run_id: w.runId, call_id: w.callId, attempt: w.attempt, outcome: w.outcome, root: w.root, until_ms: untilMs })));
  }, { lockTimeoutMs: TRANSCRIPT_LOCK_MS }));
}

const waitOf = (r: { run_id: number; call_id: number; attempt: number; outcome: string; root: string | null }): TranscriptWait => ({
  runId: Number(r.run_id), callId: Number(r.call_id), attempt: Number(r.attempt), outcome: r.outcome as TranscriptWait["outcome"], root: r.root,
});

/** Whether a transcript is still awaited for `secretHash`: 1 statement. */
export async function loadTranscriptWait(db: Db, secretHash: string, now: number): Promise<boolean> {
  const q = queryDb(db);
  return (await q.get(q.k.selectFrom("main.transcript_waits").select("run_id").where("secret_hash", "=", secretHash).where("until_ms", ">=", now))) !== undefined;
}

/** Takes the wait of `secretHash` (one upload per attempt), or null when there is none: 1 statement. */
export async function takeTranscriptWait(db: Db, secretHash: string): Promise<TranscriptWait | null> {
  const q = queryDb(db);
  const r = await retryRows(db, () => atomically(db, 1, async () => await q.get(q.k.deleteFrom("main.transcript_waits").where("secret_hash", "=", secretHash).returning(["run_id", "call_id", "attempt", "outcome", "root"])), { lockTimeoutMs: TRANSCRIPT_LOCK_MS }));
  return r ? waitOf(r) : null;
}
