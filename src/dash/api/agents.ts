// Agent runs and rates over JSON; everyone signed in reads. Refused runs and their counts are for operators and maintainers.
import { getRun, RunQueryError } from "../../agents/runs.ts";
import { HttpError } from "../server/util.ts";
import type { Req } from "../types.ts";
import { hiddenRepos } from "./visible.ts";
import { canSeeInternals } from "./staff.ts";
import type { Db } from "../../db/index.ts";
import type { Res } from "../types.ts";
import { loadTranscript, type TranscriptRow } from "../../data/inference/index.ts";
import { saveStore, storeStatus, testStore, transcriptObject, transcriptView } from "../../transcripts/index.ts";
import { runTranscript as runTranscriptOf } from "../../transcripts/live.ts";
import { sendsLiveEvents } from "../../remote/calls.ts";

const wrap = async <T>(f: () => Promise<T | Promise<T>>): Promise<T> => {
  try {
    return await f();
  } catch (e) {
    if (e instanceof RunQueryError) throw new HttpError(e.status, e.message);
    throw e;
  }
};

/** A transcript the requester may read: operators and maintainers, of a run in a repo they see. Throws HttpError. */
async function readable(db: Db, req: Req): Promise<TranscriptRow> {
  if (!canSeeInternals(req)) throw new HttpError(403, "only operators and maintainers read transcripts");
  if (!/^\d{1,15}$/.test(req.params.id ?? "") || !/^\d{1,15}$/.test(req.params.tid ?? "")) throw new HttpError(400, "not a transcript id");
  const run = await wrap(async () => await getRun(db, Number(req.params.id), { hidden: await hiddenRepos(db, req), texts: false }));
  const t = await loadTranscript(db, run.id, Number(req.params.tid));
  if (!t) throw new HttpError(404, `run ${run.id} has no transcript ${req.params.tid}`);
  return t;
}

/** A run's newest stored transcript, or its live events after `?after=` while none is stored: operators and maintainers, of a run in a repo they see. Reads only the database. */
export const runTranscript = async (db: Db, req: Req) => {
  if (!canSeeInternals(req)) throw new HttpError(403, "only operators and maintainers read transcripts");
  if (!/^\d{1,15}$/.test(req.params.id ?? "")) throw new HttpError(400, "not a run id");
  const after = req.query.get("after") ?? "0";
  if (!/^\d{1,15}$/.test(after)) throw new HttpError(400, "after must be a batch id");
  const run = await wrap(async () => await getRun(db, Number(req.params.id), { hidden: await hiddenRepos(db, req), texts: false }));
  return await runTranscriptOf(db, run, Number(after), run.state === "running" ? await sendsLiveEvents(db, run.id) : null);
};

// The transcript reads ask the store (a bucket, for most instances), so their routes run outside `db.together`.
export const transcript = async (db: Db, req: Req) => {
  const t = await readable(db, req);
  try { return await transcriptView(db, t); } catch (e) { throw new HttpError(502, (e as Error).message); }
};

/** The stored gzip JSONL as a file. */
export async function transcriptDownload(db: Db, req: Req): Promise<Res> {
  try {
    const t = await readable(db, req);
    let body: Buffer;
    try { body = await transcriptObject(db, t); } catch (e) { throw new HttpError(502, (e as Error).message); }
    return { body, headers: { "content-type": "application/gzip", "content-disposition": `attachment; filename="run-${t.runId}-transcript-${t.id}.jsonl.gz"`, "x-content-type-options": "nosniff", "cache-control": "private, no-cache" } };
  } catch (e) {
    if (e instanceof HttpError) return { status: e.status, json: { error: e.message } };
    throw e;
  }
}

// Admin: where transcripts are stored (operator routes).
export const storeGet = async (db: Db) => await storeStatus(db);
export const storePut = async (db: Db, req: Req) => {
  try { await saveStore(db, req.json ?? null, req.user.login); } catch (e) { throw new HttpError(400, (e as Error).message); }
  return await storeStatus(db);
};
export const storeClear = async (db: Db, req: Req) => {
  await saveStore(db, null, req.user.login);
  return await storeStatus(db);
};
export const storeTest = async (db: Db, req: Req) => await testStore(db, req.json && typeof req.json === "object" && Object.keys(req.json).length ? req.json : null);
