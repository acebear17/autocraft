// Live transcripts: the events of a running model call as its Task Runner streams them (ROUTES.live), cleaned like a stored
// transcript's lines and kept in the database. On an instance with a transcript store, the stored transcript replaces them
// (insertTranscript), and those of a run whose transcript can no longer come are dropped; without a store they are the run's
// transcript, kept for LIVE_KEEP_MS.
import type { Db } from "../db/index.ts";
import { appendLiveChunk, loadLiveChunks, loadRunTranscripts, pruneLiveChunks } from "../data/inference/index.ts";
import type { RunTranscriptView, TranscriptEntry } from "../../web/src/api/types.ts";
import { HttpError } from "../dash/server/util.ts";
import { LIVE_BATCH_MAX, TRANSCRIPT_WAIT_S } from "../remote/protocol.ts";
import { ENTRIES_MAX, entriesOf, summaryOf, transcriptsOn } from "./index.ts";
import { storedLine } from "./prepare.ts";

/** Bytes (UTF-8) of live events kept per run; past it only their count. */
export const LIVE_RUN_MAX = 8 * 1024 * 1024;
/** How long the live events of a run that never got a stored transcript are kept. */
export const LIVE_KEEP_MS = 7 * 24 * 3600_000;
/** The most events one batch may hold. */
const BATCH_EVENTS_MAX = 2000;

const count = (v: unknown): number => (typeof v === "number" && Number.isFinite(v) && v >= 0 ? Math.min(Math.floor(v), 1e9) : 0);

/** Stores one batch of a running call's events under its agent run. Lines that are no JSON object, or longer than a batch may be, count as left out. */
export async function addLiveEvents(db: Db, lease: { id: number; runId: number | null; root: string | null }, raw: unknown, nowMs: number): Promise<void> {
  const body = (raw && typeof raw === "object" ? raw : {}) as { events?: unknown; omitted?: unknown };
  if (!Array.isArray(body.events) || body.events.length > BATCH_EVENTS_MAX) throw new HttpError(400, `events must be a list of at most ${BATCH_EVENTS_MAX} transcript lines`);
  if (lease.runId === null) return;
  let omitted = count(body.omitted);
  const lines: string[] = [];
  for (const x of body.events) {
    const l = typeof x === "string" && x.length <= LIVE_BATCH_MAX ? storedLine(x, lease.root) : null;
    if (l) lines.push(l.text);
    else omitted++;
  }
  if (lines.length || omitted) await appendLiveChunk(db, { runId: lease.runId, callId: lease.id, lines, omitted, atMs: nowMs }, LIVE_RUN_MAX);
}

/**
 * Drops live events after LIVE_KEEP_MS; with a transcript store also those of runs that ended longer ago than a transcript
 * is taken after the submit, whose stored transcript did not come.
 */
export async function pruneLiveEvents(db: Db, nowMs: number): Promise<void> {
  await pruneLiveChunks(db, nowMs - LIVE_KEEP_MS, await transcriptsOn(db) ? new Date(nowMs - (TRANSCRIPT_WAIT_S + 5 * 60) * 1000).toISOString() : null);
}

/** The most batches one read returns; a reader that gets `more` reads on from the cursor. */
const READ_CHUNKS = 200;

/**
 * A run's transcript as its page shows it: the newest stored transcript's summary (its entries are read by id), or, while
 * none is stored, the live events after batch `after`: from the start, the latest ENTRIES_MAX entries with how many came
 * before them; later, only what came since, which the page adds to what it has. `sendsLive` says whether the run's Task
 * Runner sends live events (null: unknown).
 */
export async function runTranscript(db: Db, run: { id: number; state: string; progress?: string }, after: number, sendsLive: boolean | null): Promise<RunTranscriptView> {
  const running = run.state === "running";
  const base = { runId: run.id, running, progress: running ? run.progress ?? null : null, sendsLive, storeOn: await transcriptsOn(db) };
  const stored = (await loadRunTranscripts(db, run.id)).at(-1);
  if (stored) return { ...base, transcript: summaryOf(stored), live: null };
  const chunks = await loadLiveChunks(db, run.id, after, READ_CHUNKS);
  if (!chunks.length && after === 0) return { ...base, transcript: null, live: null };
  const entries: TranscriptEntry[] = [];
  let events = 0;
  for (const c of chunks) {
    if (c.omitted > 0) entries.push({ at: null, kind: "event", text: `${c.omitted} events left out of the live view` });
    events += c.events;
    for (const line of c.lines ? c.lines.split("\n") : []) {
      let v: { at?: string | null; event?: unknown };
      try { v = JSON.parse(line) as typeof v; } catch { continue; }
      entries.push(...entriesOf(v.at ?? null, v.event));
    }
  }
  const earlier = after === 0 ? Math.max(0, entries.length - ENTRIES_MAX) : 0;
  return {
    ...base, transcript: null,
    live: { from: after, cursor: chunks.at(-1)?.id ?? after, more: chunks.length === READ_CHUNKS, entries: earlier ? entries.slice(earlier) : entries, events, earlier },
  };
}
