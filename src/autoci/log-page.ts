// The log of an AutoCraft CI run as plain text, at /ci/<run id>/log, the "AutoCraft CI" check's link. Served without sign-in,
// and only for a public repo, whose CI output is as public as its code; a private repo's run answers 404 here and its check links
// to the item page, which needs sign-in. The run id alone names the page: every run of a public repo is meant to be readable.
// The page holds the log's last CI_LOG_PAGE_BYTES. An ended run's log does not change until the run starts again, so its page
// carries an ETag and is kept in a small in-process cache.
import { createHash } from "node:crypto";
import type { Db } from "../db/index.ts";
import { loadCiRun, loadTaskLog, loadTasks, type CiRunRow } from "../data/build/index.ts";
import { loadRepos } from "../data/mirror/index.ts";
import { stepLines } from "./report.ts";

export const CI_LOG_PATH = /^\/ci\/(\d{1,12})\/log$/;
/** The end of the log a page shows. */
export const CI_LOG_PAGE_BYTES = 2 * 1024 * 1024;
/** Ended runs' pages kept in memory, the least recently served dropped first. */
const CACHE_MAX = 8;
const cache = new Map<number, { etag: string; page: CiLogPage }>();

/** `etag`: an ended run's page, which a client may cache; 304 when it matched the request's `If-None-Match`. */
export type CiLogPage = { status: number; text: string; etag?: string };

/** An ended run's page changes only when the run starts again (a new task or start) or ends anew. */
const etagOf = (run: CiRunRow): string => `"${createHash("sha256").update(`${run.id}:${run.taskId}:${run.createdAt}:${run.endedAt}`).digest("hex").slice(0, 32)}"`;

/**
 * The page at `pathname` (CI_LOG_PATH): the run's head, its state, the steps its latest task ended so far with their times (the
 * steps of a parallel run, which ran at the same time and whose output is interleaved in the log, together), and the end of the
 * task's log; or a 404.
 */
export async function ciLogPage(db: Db, pathname: string, o: { ifNoneMatch?: string } = {}): Promise<CiLogPage> {
  const id = Number(CI_LOG_PATH.exec(pathname)?.[1]);
  const run = Number.isSafeInteger(id) ? await loadCiRun(db, id) : null;
  const repo = run ? (await loadRepos(db, { names: [run.repo] })).get(run.repo) : undefined;
  if (!run || repo?.visibility !== "public") return { status: 404, text: "No such log.\n" };
  const etag = run.state === "ended" ? etagOf(run) : undefined;
  if (etag) {
    if (o.ifNoneMatch?.split(",").some((t) => t.trim().replace(/^W\//, "") === etag)) return { status: 304, text: "", etag };
    const hit = cache.get(run.id);
    if (hit?.etag === etag) { cache.delete(run.id); cache.set(run.id, hit); return hit.page; }
  }
  const where = run.number > 0 ? `${run.repo}#${run.number}` : `${run.repo} default branch`;
  const state = run.state === "active" ? "running" : run.conclusion ?? "ended";
  const head = `AutoCraft CI run ${run.id}: ${where} at ${run.head}, ${state}${run.summary ? `\n${run.summary}` : ""}\n\n`;
  let text: string;
  if (run.taskId === null) text = `${head}No build has started yet.\n`;
  else {
    const [log, task] = await Promise.all([loadTaskLog(db, run.taskId, CI_LOG_PAGE_BYTES), loadTasks(db, [run.taskId]).then((m) => m.get(run.taskId!))]);
    const lines = task ? stepLines(task.plan, task.results) : [];
    const steps = lines.length ? `Steps:\n${lines.join("\n")}\n\n` : "";
    text = `${head}${steps}${log.truncated ? `[only the last ${CI_LOG_PAGE_BYTES / (1024 * 1024)} MB of the log are shown]\n` : ""}${log.text || "No output yet.\n"}`;
  }
  const page: CiLogPage = { status: 200, text, ...(etag ? { etag } : {}) };
  if (etag) {
    cache.delete(run.id);
    cache.set(run.id, { etag, page });
    while (cache.size > CACHE_MAX) cache.delete(cache.keys().next().value!);
  }
  return page;
}
