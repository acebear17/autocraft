// The source of a build task on a repo that is not public. GitHub's anonymous tarball download (codeload) answers 404 for every
// commit of an internal or private repository, so such a task's worker reads the commit from AutoCraft's clone instead: the worker
// API's `GET /worker/tasks/<id>/source` (src/build/worker-api.ts) streams `git archive` of the task's head, as a workspace is seeded
// (src/build/workspace-launch.ts withArchive), with the repo's source size limit and the clone repair. Only the archive reaches the
// worker; no credential does. A build pod's task stage (network `api`, with the pod key) writes it to the task's volume and the
// source stage unpacks it under the same limits and rules as a download (src/worker/pod.ts); a standalone worker unpacks the
// response as it comes (src/worker/executor.ts).
//
// What it answers before any byte of the tar is sent: 404 with `refused: "missing"` and a text beginning SOURCE_MISSING when GitHub
// has no such commit, 413 with `refused: "size"`, `bytes` and `limitBytes` for a source over the repo's limit, else 502 with the
// reason (a failed fetch, a clone that stays incomplete). A git archive that fails partway cuts the response; withArchive still
// repairs the clone, so the next try reads it whole.
import type { ServerResponse } from "node:http";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { Db } from "../db/index.ts";
import { SOURCE_MISSING, type CloneSourceAnswer } from "../worker/tarball.ts";
import { sourceLimit, SourceTooLargeError } from "./source-limit.ts";
import { withArchive, type RepairOpts } from "./workspace-launch.ts";

/** git's words, in a failed fetch of a commit, for a commit the server does not have. */
const COMMIT_GONE = /not our ref|couldn't find remote ref|unadvertised object|no such remote ref/i;

/** Whether a failed fetch of a commit (cloneWith, or the clone repair's fetch) says GitHub has no such commit. */
export const commitGone = (e: unknown): boolean => e instanceof Error && /^git fetch failed:/.test(e.message) && COMMIT_GONE.test(e.message);

/** The response a clone source that was not streamed gets: why, as CloneSourceAnswer reads it. */
export function cloneSourceRefusal(e: unknown, repo: string, sha: string): CloneSourceAnswer {
  if (e instanceof SourceTooLargeError) return { status: 413, error: e.message, refused: "size", bytes: e.bytes, limitBytes: e.limitBytes };
  if (commitGone(e)) return { status: 404, error: `${SOURCE_MISSING} (GitHub has no commit ${sha.slice(0, 8)} of ${repo})`, refused: "missing" };
  const why = (e as Error).message?.replace(/[\u0000-\u001f\u007f]+/g, " ").trim().slice(0, 300) || "no reason given";
  return { status: 502, error: `AutoCraft's clone of ${repo} could not give ${sha.slice(0, 8)}: ${why}` };
}

/** The tar after its first chunk, which `first` holds. */
async function* resumed(first: IteratorResult<Buffer>, rest: AsyncIterator<Buffer>): AsyncGenerator<Buffer> {
  try {
    if (first.done) return;
    yield first.value;
    for (let r = await rest.next(); !r.done; r = await rest.next()) yield r.value;
  } finally {
    // A response that ended early (the client went away) ends the archive's stream too, which stops git.
    await rest.return?.();
  }
}

/**
 * Streams the tar of `t.headSha` from AutoCraft's clone of `t.repo` into `res`, within the repo's source size limit, or answers
 * why not (cloneSourceRefusal) when nothing was sent yet. The headers wait for the tar's first chunk, so a git archive that fails
 * at once is retried after the clone repair with nothing sent. A client that goes away stops git.
 */
export async function serveCloneSource(db: Db, t: { repo: string; headSha: string }, res: ServerResponse, o: { repair?: RepairOpts; log?: (line: string) => void } = {}): Promise<void> {
  try {
    await withArchive(t.repo, t.headSha, await sourceLimit(db, t.repo), async (src) => {
      if (res.headersSent || res.destroyed) throw new Error("the source stream was cut partway");
      const it = src.open()[Symbol.asyncIterator]();
      try {
        const first = await it.next();
        // A client that left while git made its first chunk: the pipe would fail before `resumed` runs, which alone stops git.
        if (res.destroyed) throw new Error("the client went away before the source stream began");
        res.writeHead(200, { "content-type": "application/x-tar", "cache-control": "no-store", "x-content-type-options": "nosniff" });
        await pipeline(Readable.from(resumed(first, it)), res);
      } finally {
        await it.return?.();
      }
      // Once bytes are sent a second stream cannot follow: withArchive repairs the clone and throws git's reason.
    }, o.repair, () => !res.headersSent);
  } catch (e) {
    if (res.headersSent) {
      o.log?.(`worker api: the source of ${t.repo}@${t.headSha.slice(0, 8)} was cut: ${(e as Error).message}`);
      res.destroy();
      return;
    }
    const a = cloneSourceRefusal(e, t.repo, t.headSha);
    if (a.status === 502) o.log?.(`worker api: the source of ${t.repo}@${t.headSha.slice(0, 8)} failed: ${(e as Error).stack ?? e}`);
    const body = JSON.stringify(a);
    res.writeHead(a.status, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", "x-content-type-options": "nosniff", "content-length": Buffer.byteLength(body) });
    res.end(body);
  }
}
