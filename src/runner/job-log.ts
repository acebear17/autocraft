// Job logs in the database. A job's process writes its log file on the runner's disk; the runner copies the new whole
// lines into job_log_chunks every FLUSH_MS while the job runs and once more when it ends, so a dashboard without that
// disk can show the log. One copy writes the new lines of every running job in one INSERT (and, past the cap, one
// DELETE of the oldest chunks), never a transaction held across file reads. Only the last JOB_LOG_KEEP_BYTES of a job
// are kept, for JOB_LOG_KEEP_MS; the file keeps everything. Chunks are scrubbed before they are stored, and again when read.
import { closeSync, fstatSync, openSync, readFileSync, readSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { Db } from "../db/index.ts";
import { addLogChunks, dropLogChunks, loadLogCursors, loadLogTail, pruneLogChunks, type LogCursor } from "../data/jobs/index.ts";
import { isDataError } from "../db/errors.ts";
import { scrub } from "./scrub.ts";
import { nextTurn } from "../loop-sections.ts";
import { envVar } from "../env.ts";

/** The directory of the jobs' log files (AUTOCRAFT_RUNNER_LOGS). */
export const logsDir = (): string => envVar("RUNNER_LOGS") ?? join(homedir(), ".cache/autocraft-logs/jobs");

export const JOB_LOG_KEEP_BYTES = 256 * 1024;
/** Chunks are dropped once the kept text passes the cap by this much, so the DELETE runs once per this many bytes, not per copy. */
const DROP_SLACK_BYTES = 64 * 1024;
export const JOB_LOG_FLUSH_MS = 5_000;
/** Postgres text cannot hold NUL; the other C0 controls (bar tab, newline, carriage return) are terminal noise. */
// eslint-disable-next-line no-control-regex
const CONTROLS = /[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g;

/** The bytes of `path` from `from` (an offset, or one computed from the size) to its end; null when the file cannot be read. */
function readRange(path: string, from: number | ((size: number) => number)): { buf: Buffer; start: number; size: number } | null {
  let fd: number;
  try {
    fd = openSync(path, "r");
  } catch {
    return null;
  }
  try {
    const size = fstatSync(fd).size;
    const start = typeof from === "function" ? from(size) : from;
    const buf = Buffer.alloc(Math.max(0, size - start));
    if (buf.length) readSync(fd, buf, 0, buf.length, start);
    return { buf, start, size };
  } finally {
    closeSync(fd);
  }
}

type Chunk = { job_id: number; seq: number; start: number; next_start: number; chunk: string; at: string };

/** The longest a copy reads and scrubs logs before it lets the event loop turn. */
const TURN_MS = 20;

/**
 * Chunk numbers each run of a job has: claim N numbers its chunks from N * RUN_SEQS + 1. A run that gave the job up (parked,
 * or lost its lease) still writes its last chunk while the next run, in another process, writes its first, and neither
 * can take the other's number; the later run's chunks sort after the earlier run's.
 */
const RUN_SEQS = 2 ** 32;
/**
 * A chunk the database refused as data this many copies in a row is skipped: a one-line note takes its place, the file keeps
 * its text. Other failures (a lost connection, a timeout, a lock wait) are tried again at the next copy, however often.
 */
const SKIP_AFTER_FAILURES = 3;

/**
 * Copies one run's log file into job_log_chunks. One per running job, in the host that claimed it; written by `JobLogs.copy`.
 * `epoch` is the run's claim number (claimJob; 0 for a run without a lease, which never resumes).
 */
export class JobLogCopy {
  readonly job: number;
  readonly path: string;
  readonly epoch: number;
  #offset = 0;
  #seq: number;
  #kept: { seq: number; bytes: number }[] = [];
  #resuming: boolean;
  #lastAt = 0;
  #failures = 0;

  private constructor(job: number, path: string, epoch: number, resuming: boolean) {
    this.job = job;
    this.path = path;
    this.epoch = epoch;
    this.#seq = epoch * RUN_SEQS;
    this.#resuming = resuming;
  }

  /** A resumed run goes on after what the table holds of the job, read at its first copy (`resume`). */
  get resuming(): boolean {
    return this.#resuming;
  }

  /** `resumed`: an earlier run of the job may have stored log text; the first copy reads where it ends. */
  static open(job: number, path: string, epoch = 0, resumed = false): JobLogCopy {
    return new JobLogCopy(job, path, epoch, resumed);
  }

  /** Where the next chunk starts in the file. */
  get offset(): number {
    return this.#offset;
  }

  /**
   * Goes on after what earlier runs of the job stored (`cursor`), copying the file from `start`: where an earlier run of the
   * job copied it to (JobLogs), or its start. A file shorter than `start` is another file, copied from its start.
   */
  resume(cursor: LogCursor | undefined, start: number): void {
    this.#resuming = false;
    const size = readRange(this.path, (s) => s)?.size ?? 0;
    this.#offset = start <= size ? start : 0;
    if (!cursor) return;
    this.#kept = [...cursor.kept];
    this.#seq = Math.max(this.epoch * RUN_SEQS, this.#kept.at(-1)?.seq ?? 0);
  }

  /** The next chunk: the new whole lines (with `final`, a last partial line too), scrubbed; null when nothing is new or it is not yet time. */
  next(final: boolean, nowMs: number): Chunk | null {
    if (this.#resuming) return null;
    if (!final && nowMs - this.#lastAt < JOB_LOG_FLUSH_MS) return null;
    this.#lastAt = nowMs;
    // More new text than the cap keeps: only its end is read.
    const r = readRange(this.path, (size) => Math.max(this.#offset, size - JOB_LOG_KEEP_BYTES));
    if (!r || !r.buf.length) return null;
    let buf = r.buf;
    if (r.start > this.#offset) buf = buf.subarray(buf.indexOf(10) + 1);
    const start = r.start + (r.buf.length - buf.length);
    if (!final) {
      const nl = buf.lastIndexOf(10);
      if (nl < 0) return null;
      buf = buf.subarray(0, nl + 1);
    }
    if (!buf.length) return null;
    return { job_id: this.job, seq: this.#seq + 1, start, next_start: start + buf.length, chunk: scrub(buf.toString("utf8").replace(CONTROLS, "")), at: new Date(nowMs).toISOString() };
  }

  /** Records a written chunk; the highest seq to drop once the kept text passes the cap, else 0. */
  wrote(c: Chunk): number {
    this.#failures = 0;
    this.#seq = c.seq;
    this.#offset = c.next_start;
    this.#kept.push({ seq: c.seq, bytes: Buffer.byteLength(c.chunk) });
    let total = this.#kept.reduce((a, k) => a + k.bytes, 0);
    if (total <= JOB_LOG_KEEP_BYTES + DROP_SLACK_BYTES) return 0;
    let upTo = 0;
    while (this.#kept.length > 1 && total > JOB_LOG_KEEP_BYTES) {
      const k = this.#kept.shift()!;
      total -= k.bytes;
      upTo = k.seq;
    }
    return upTo;
  }

  /** Records a failed write of `c`; when it is skipped, the note to store in its place (under its number and offsets), else null. */
  failed(c: Chunk, e: unknown): Chunk | null {
    if (!isDataError(e)) {
      this.#failures = 0;
      return null;
    }
    if (++this.#failures < SKIP_AFTER_FAILURES) return null;
    this.#failures = 0;
    return { ...c, chunk: `[log text skipped: ${c.next_start - c.start} bytes could not be stored]\n` };
  }

  /** Goes on after `c` without storing it (its note could not be stored either). */
  passed(c: Chunk): void {
    this.#seq = c.seq;
    this.#offset = c.next_start;
  }
}

/** The file beside a job's log file that holds how far its text was copied into job_log_chunks. */
export const copiedPath = (logPath: string): string => `${logPath}.copied`;

/** How far the log file at `logPath` was copied, from the file beside it; 0 when there is none (a file no copy read). */
function readCopied(logPath: string): number {
  try {
    const n = Number(readFileSync(copiedPath(logPath), "utf8"));
    return Number.isSafeInteger(n) && n >= 0 ? n : 0;
  } catch {
    return 0;
  }
}

/** Writes how far the log file at `logPath` was copied: a new file renamed over the old, so a reader never sees half of it. */
function writeCopied(logPath: string, offset: number): void {
  const path = copiedPath(logPath);
  try {
    writeFileSync(`${path}.tmp`, String(offset));
    renameSync(`${path}.tmp`, path);
  } catch {
    // A missing offset only means a resumed run on this file copies it again from its start.
  }
}

/**
 * The log copies of one job host: they run one after another, so a copy never reads a file while an earlier copy of it is
 * being written. After each copy, the file beside a job's log file records how far it was copied, so a resumed run on that
 * file, in any process, goes on from there; a run on a file without one (another host's disk, a new disk) copies its file
 * from the start. No text is lost or stored twice.
 */
export class JobLogs {
  #queue: Promise<void> = Promise.resolve();

  /**
   * Copies the new lines of `copies` in one INSERT (and, for the jobs past the cap, one DELETE), after the copies queued
   * before it. `final` copies everything now, partial last lines too, whatever the time since the last copy.
   */
  copy(db: Db, copies: JobLogCopy[], final = false): Promise<void> {
    const run = this.#queue.then(() => this.#copy(db, copies, final));
    this.#queue = run.catch(() => { /* the caller sees the failure; the next copy reads the lines again */ });
    return run;
  }

  async #copy(db: Db, copies: JobLogCopy[], final: boolean): Promise<void> {
    const resuming = copies.filter((c) => c.resuming);
    if (resuming.length) {
      const cursors = await loadLogCursors(db, resuming.map((c) => c.job));
      for (const c of resuming) c.resume(cursors.get(c.job), readCopied(c.path));
    }
    const before = copies.map((c) => c.offset);
    try {
      await this.#store(db, copies, final);
    } finally {
      copies.forEach((c, i) => { if (c.offset !== before[i]) writeCopied(c.path, c.offset); });
    }
  }

  async #store(db: Db, copies: JobLogCopy[], final: boolean): Promise<void> {
    const nowMs = Date.now();
    // Reading and scrubbing the new text of every running job can take long: the event loop turns between jobs every TURN_MS.
    const chunks: { copy: JobLogCopy; n: Chunk }[] = [];
    let since = performance.now();
    for (const c of copies) {
      const n = c.next(final, nowMs);
      if (n) chunks.push({ copy: c, n });
      if (performance.now() - since >= TURN_MS) {
        await nextTurn();
        since = performance.now();
      }
    }
    if (!chunks.length) return;
    let stored = chunks;
    let error: unknown = null;
    const notes: { copy: JobLogCopy; n: Chunk }[] = [];
    const failed = (c: (typeof chunks)[number], err: unknown): void => {
      const note = c.copy.failed(c.n, err);
      if (!note) return;
      console.error(`job log copy skipped bytes ${c.n.start}-${c.n.next_start} of job ${c.copy.job} after ${SKIP_AFTER_FAILURES} failures: ${(err as Error)?.message ?? String(err)}`);
      notes.push({ copy: c.copy, n: note });
    };
    try {
      await addLogChunks(db, chunks.map(({ n }) => n));
    } catch (e) {
      error = e;
      // One bad row must not block the others: write each job's chunk on its own.
      stored = [];
      if (chunks.length < 2) failed(chunks[0]!, e);
      else {
        for (const c of chunks) {
          try {
            await addLogChunks(db, [c.n]);
            stored.push(c);
          } catch (err) {
            console.error(`job log copy failed for job ${c.copy.job}: ${(err as Error).message}`);
            failed(c, err);
          }
        }
      }
    }
    if (notes.length) {
      try {
        await addLogChunks(db, notes.map(({ n }) => n));
      } catch (err) {
        console.error(`job log copy: skip notes not stored: ${(err as Error)?.message ?? String(err)}`);
        for (const { copy, n } of notes) copy.passed(n);
        notes.length = 0;
      }
    }
    const drops = [...stored, ...notes].flatMap(({ copy, n }) => { const upTo = copy.wrote(n); return upTo ? [{ job: copy.job, upTo }] : []; });
    if (drops.length) await dropLogChunks(db, drops);
    if (!stored.length) throw error;
  }
}

/** Stored log text is kept this long, apart from the job rows (pruneJobs keeps those 10 years). */
export const JOB_LOG_KEEP_MS = 90 * 24 * 3600_000;

/** Deletes stored log chunks older than JOB_LOG_KEEP_MS, a batch at a time; returns how many. */
export async function pruneJobLogs(db: Db, nowMs: number = Date.now()): Promise<number> {
  const before = new Date(nowMs - JOB_LOG_KEEP_MS).toISOString();
  let n = 0;
  for (;;) {
    const done = await pruneLogChunks(db, before, 500);
    n += done;
    if (done < 500) return n;
  }
}

/** The last `bytes` of a job's stored log, from whole lines; truncated when earlier text is not shown. */
export async function storedLogTail(db: Db, job: number, bytes: number): Promise<{ log: string; logTruncated: boolean } | null> {
  return await loadLogTail(db, job, bytes);
}
