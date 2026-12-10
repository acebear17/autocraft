// Compaction of the cached clones (fixupDir). Every fetch keeps what it receives as a pack of its own (fetch.unpackLimit=1) and
// merge commits are written loose, so a clone that is fetched into all day gathers hundreds of packs and thousands of loose
// objects. Each git command then opens pack index after pack index on the shared volume, and the simplest read takes seconds.
// git's own automatic gc is off for the clones (HARDENING): it runs detached, dies with its pod, and its gc.pid holds the next
// one off for hours. The periodic process compacts them instead (the `git: compact` chore, src/mirror.ts syncChores).
//
// A clone is compacted once it holds more than PACK_LIMIT packs or about LOOSE_LIMIT loose objects: a geometric repack rolls the
// small packs and the loose objects into one pack and leaves the larger packs that already form a geometric progression, so the
// work done is about the size of what was fetched since the last compaction. No object is dropped: what a fetch by commit id
// brought without a ref stays. A compaction that fails, runs past COMPACT_TIMEOUT_MS, ends with the clone still past the limits, or
// was ended with its process (its start record is left) is recorded in the clone and not tried again for COMPACT_BACKOFF_MS; a
// clone whose compaction failed twice in a row is a stored fault health lists (the `compact` pass, src/runner/core-pass-faults.ts).
import { spawn } from "node:child_process";
import { readdir, readFile, stat, unlink, writeFile } from "node:fs/promises";
import { hostname } from "node:os";
import { join } from "node:path";
import type { Db } from "../db/index.ts";
import { EXEC_TIMEOUT_MS, type Exec, type ExecResult } from "./exec.ts";
import { FETCH_LOCK, LEFTOVER_MS, withFileLock } from "./fetch-lock.ts";
import { failReason, fixupDir, Git, NETWORK_GIT_TIMEOUT_MS } from "./git.ts";

/** Packs past which a clone is compacted. */
export const PACK_LIMIT = 32;
/** Loose objects (estimated from one of git's 256 fan-out directories) past which a clone is compacted. */
export const LOOSE_LIMIT = 2_000;
/**
 * How long one repack may run. The first roll-up of a large clone that gathered a thousand packs rewrites them all once, on a
 * network volume; later ones roll up only what came since.
 */
export const COMPACT_TIMEOUT_MS = 45 * 60_000;
/** How long the commit-graph write may run. */
export const GRAPH_TIMEOUT_MS = 10 * 60_000;
/** How long a clone whose compaction failed is left alone before it is tried again. */
export const COMPACT_BACKOFF_MS = 3 * 60 * 60_000;
/** Age past which a gc.pid is a leftover: git's automatic gc is off for the clones, so none of ours runs this long. */
export const GC_PID_STALE_MS = 60 * 60_000;
/** The file in a clone that records a compaction under way or its last failure; a success removes it. */
export const COMPACT_RECORD = "autocraft-compact.json";
/** Consecutive failed compactions of a clone after which health lists it. */
export const COMPACT_FAULT_AFTER = 2;

/** The numbers that decide whether a clone is compacted. */
export type CloneShape = { packs: number; loose: number };

/** One clone's compaction: before and after, how long it took, and why it failed with the failures in a row, that one included. */
export type Compaction = { repo: string; before: CloneShape; after?: CloneShape; ms: number; failures: number; error?: string };

/** Whether the .keep file `path` is a leftover of a killed fetch: a `fetch-pack` keep older than any fetch runs. */
async function leftoverKeep(path: string, now: number): Promise<boolean> {
  try {
    return now - (await stat(path)).mtimeMs > NETWORK_GIT_TIMEOUT_MS && (await readFile(path, "utf8")).startsWith("fetch-pack");
  } catch {
    return false;
  }
}

/**
 * The packs in the clone at `dir` that a compaction rolls up (temporary ones aside, and those a .keep file holds aside unless it
 * is a leftover the compaction removes), and its loose objects estimated from fan-out directory 17.
 */
export async function cloneShape(dir: string, now = Date.now()): Promise<CloneShape> {
  const packDir = join(dir, "objects", "pack");
  const names = new Set(await readdir(packDir).catch(() => [] as string[]));
  let packs = 0;
  for (const n of names) {
    if (!n.endsWith(".pack") || !n.startsWith("pack-")) continue;
    const keep = `${n.slice(0, -".pack".length)}.keep`;
    if (!names.has(keep) || await leftoverKeep(join(packDir, keep), now)) packs++;
  }
  const fan = (await readdir(join(dir, "objects", "17")).catch(() => [] as string[])).length;
  return { packs, loose: fan * 256 };
}

/** Whether a clone of `shape` is compacted. */
export const needsCompaction = (shape: CloneShape): boolean => shape.packs > PACK_LIMIT || shape.loose > LOOSE_LIMIT;

/**
 * The clone's compaction record: `startedAt` without `failedAt` is a compaction that never ended (its process was killed), which
 * counts as failed at its start; `failures` counts the failures in a row, that one included.
 */
type CompactRecord = { startedAt?: number; failedAt?: number; error?: string; failures?: number };

async function readRecord(dir: string): Promise<CompactRecord> {
  try {
    const r = JSON.parse(await readFile(join(dir, COMPACT_RECORD), "utf8")) as CompactRecord;
    return r && typeof r === "object" ? r : {};
  } catch {
    return {};
  }
}

/** When the record's last failure was (a compaction that never ended failed at its start), or null for none. */
const failedAt = (r: CompactRecord): number | null => {
  const at = Number(r.failedAt ?? r.startedAt);
  return Number.isFinite(at) ? at : null;
};

/**
 * Removes the clone's gc.pid when it is a leftover: one this host wrote for a process that is gone, or one older than
 * GC_PID_STALE_MS (written on another host, which cannot be asked).
 */
async function clearStaleGcPid(dir: string, now: number): Promise<void> {
  const p = join(dir, "gc.pid");
  try {
    const [text, st] = await Promise.all([readFile(p, "utf8"), stat(p)]);
    const [pid, host] = text.trim().split(/\s+/);
    const mine = host === hostname();
    const alive = mine && Number(pid) > 0 && (() => { try { process.kill(Number(pid), 0); return true; } catch { return false; } })();
    if ((mine && !alive) || now - st.mtimeMs > GC_PID_STALE_MS) await unlink(p);
  } catch {
    // none, or gone already
  }
}

/**
 * Removes what a killed repack or fetch left in the pack directory: a repack's `.tmp-<pid>-pack-*` files past LEFTOVER_MS (only
 * this compaction repacks), and temporary packs and a fetch's `fetch-pack` .keep files past NETWORK_GIT_TIMEOUT_MS (a fetch may
 * still be writing them that long). Run under the clone's fetch lock only.
 */
async function sweepLeftovers(dir: string, now: number): Promise<void> {
  const packs = join(dir, "objects", "pack");
  for (const n of await readdir(packs).catch(() => [] as string[])) {
    const p = join(packs, n);
    try {
      if (/^\.tmp-\d+-pack/.test(n)) {
        if (now - (await stat(p)).mtimeMs > LEFTOVER_MS) await unlink(p);
      } else if (/^tmp_(pack|idx|rev)_/.test(n)) {
        if (now - (await stat(p)).mtimeMs > NETWORK_GIT_TIMEOUT_MS) await unlink(p);
      } else if (n.endsWith(".keep") && await leftoverKeep(p, now)) {
        await unlink(p);
      }
    } catch {
      // gone already
    }
  }
}

/**
 * Runs a command in a process group of its own and ends the whole group at its time limit (SIGTERM, then SIGKILL 10 s later)
 * and when this process exits: `git repack` leaves its `pack-objects` running when only it is ended.
 */
export const groupExec: Exec = (cmd, args, opts = {}) => new Promise<ExecResult>((resolve, reject) => {
  const started = Date.now();
  const p = spawn(cmd, args, { cwd: opts.cwd, env: opts.replaceEnv ? opts.env : { ...process.env, ...opts.env }, stdio: ["pipe", "pipe", "pipe"], detached: true });
  let stdout = "", stderr = "", ended: string | undefined;
  const kill = (sig: NodeJS.Signals): void => {
    try { if (p.pid !== undefined) process.kill(-p.pid, sig); } catch { /* gone */ }
  };
  const onExit = (): void => kill("SIGKILL");
  process.once("exit", onExit);
  let hard: NodeJS.Timeout | undefined;
  const limit = setTimeout(() => {
    ended = "SIGTERM";
    kill("SIGTERM");
    hard = setTimeout(() => { ended = "SIGKILL"; kill("SIGKILL"); }, 10_000);
  }, opts.timeoutMs ?? EXEC_TIMEOUT_MS);
  const done = (): void => { clearTimeout(limit); clearTimeout(hard); process.off("exit", onExit); };
  p.stdout.on("data", (d) => (stdout += d));
  p.stderr.on("data", (d) => (stderr += d));
  p.on("error", (e) => { done(); reject(e); });
  p.on("close", (code, signal) => {
    done();
    const sig = signal ?? ended;
    resolve({ code: code ?? 1, stdout, stderr, ms: Date.now() - started, ...(sig ? { signal: sig } : {}) });
  });
  p.stdin.on("error", () => {});
  p.stdin.end(opts.input ?? "");
});

/**
 * `run` runs git (groupExec); `now` the clock in ms; `fault` is told of a clone whose compactions failed COMPACT_FAULT_AFTER
 * times in a row or more: at the end of a failed one, and when a compaction finds the record of one that never ended.
 */
export type CompactOptions = { run?: Exec; now?: () => number; fault?: (repo: string, failures: number, error: string) => Promise<void> };

/**
 * Compacts the clone of `repo` under `root` when it needs it (needsCompaction) and its last failure is past COMPACT_BACKOFF_MS:
 * under the clone's fetch lock, a geometric repack of the small packs and the loose objects, then a commit graph of every
 * reachable commit. Null when it did not run, also when another process holds the lock past its wait. A failure is recorded in
 * the clone (COMPACT_RECORD) and returned, never thrown.
 */
export async function compactClone(root: string, repo: string, o: CompactOptions = {}): Promise<Compaction | null> {
  const now = o.now ?? Date.now;
  const dir = join(root, repo);
  await clearStaleGcPid(dir, now());
  const before = await cloneShape(dir, now());
  if (!needsCompaction(before)) return null;
  const last = failedAt(await readRecord(dir));
  if (last !== null && now() - last < COMPACT_BACKOFF_MS) return null;
  const git = new Git(o.run ?? groupExec, root, repo);
  return withFileLock(join(dir, FETCH_LOCK), async (held) => {
    if (!held) return null;
    const record = await readRecord(dir);
    const prior = record.startedAt !== undefined ? record.failures ?? 1 : 0;
    if (record.startedAt !== undefined && record.failedAt === undefined && prior >= COMPACT_FAULT_AFTER) {
      await o.fault?.(repo, prior, "the compaction was ended with its process before it finished");
    }
    const failures = prior + 1;
    const start = now();
    // Written before the repack: a compaction ended with its process leaves it, and counts as failed.
    await writeFile(join(dir, COMPACT_RECORD), JSON.stringify({ startedAt: start, failures } satisfies CompactRecord));
    await sweepLeftovers(dir, now());
    let error: string | undefined;
    const repack = await git.git(["-c", "pack.threads=2", "repack", "-d", "-l", "--geometric=2", "--no-write-bitmap-index", "--quiet"], { timeoutMs: COMPACT_TIMEOUT_MS });
    if (repack.code !== 0 || repack.signal) error = `git repack failed: ${failReason(repack)}`;
    else {
      // The commit graph speeds up the history walks (merge-base, rev-list); without it the repack still holds.
      const graph = await git.git(["commit-graph", "write", "--reachable", "--no-progress"], { timeoutMs: GRAPH_TIMEOUT_MS });
      if (graph.code !== 0 || graph.signal) error = `git commit-graph failed: ${failReason(graph)}`;
    }
    const after = await cloneShape(dir, now());
    // Still past the limits: what is left cannot be rolled up by this repack, so it is not tried again every round.
    if (!error && needsCompaction(after)) error = `still ${after.packs} packs and ~${after.loose} loose objects after the repack`;
    const ms = now() - start;
    if (error) await writeFile(join(dir, COMPACT_RECORD), JSON.stringify({ startedAt: start, failedAt: now(), error, failures } satisfies CompactRecord)).catch(() => {});
    else await unlink(join(dir, COMPACT_RECORD)).catch(() => {});
    if (error && failures >= COMPACT_FAULT_AFTER) await o.fault?.(repo, failures, error);
    return { repo, before, after, ms, failures: error ? failures : 0, ...(error ? { error } : {}) };
  });
}

/**
 * Compacts each clone under `root` (fixupDir) that needs it, one at a time, logging one line per compaction. With `db`, a clone
 * whose compactions failed COMPACT_FAULT_AFTER times in a row is stored as a fault of the `compact` pass, which health lists, and
 * one that compacted clears its fault. Returns how many ran.
 */
export async function compactClones(log: (line: string) => void, root = fixupDir(), o: Omit<CompactOptions, "fault"> & { db?: Db } = {}): Promise<number> {
  const repos = (await readdir(root, { withFileTypes: true }).catch(() => [])).filter((e) => e.isDirectory()).map((e) => e.name).sort();
  const db = o.db;
  const faults = db ? await import("../runner/core-pass-faults.ts") : null;
  const stored = async (what: string, write: () => Promise<void>): Promise<void> => {
    try { await write(); } catch (e) { log(`git compact: ${what}: the fault could not be stored: ${(e as Error).message}`); }
  };
  const fault = async (repo: string, failures: number, error: string): Promise<void> => {
    log(`git compact: ${repo}: ${failures} compactions in a row failed; listed on health until one succeeds`);
    if (faults && db) await stored(repo, () => faults.recordPassFault(db, { pass: "compact", repo, at: new Date((o.now ?? Date.now)()).toISOString(), error: `${failures} compactions in a row failed: ${error}` }));
  };
  let n = 0;
  for (const repo of repos) {
    const c = await compactClone(root, repo, { ...o, fault });
    if (!c) continue;
    n++;
    const shape = (s: CloneShape | undefined) => (s ? `${s.packs} packs, ~${s.loose} loose` : "?");
    const failed = c.error ? `; failed (${c.failures} in a row), tried again in ${COMPACT_BACKOFF_MS / 3_600_000} h: ${c.error}` : "";
    log(`git compact: ${repo}: ${shape(c.before)} → ${shape(c.after)} in ${Math.round(c.ms / 1000)} s${failed}`);
    if (!c.error && faults && db) await stored(repo, () => faults.clearPassFaults(db, [{ pass: "compact", repo }]));
  }
  return n;
}
