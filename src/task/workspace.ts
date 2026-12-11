// The workspace of an item session (design 3.1): a restricted pod (src/build) at the seed, the inputs as files below /work,
// and the change read back by the harness as a diff and made into a commit in AutoCraft's own clone. The pod holds no token
// and no network but the crate mirror, and runs the PR's code; nothing read from it is trusted, so the gate judges the diff of
// the commit as AutoCraft's own clone computes it, never the text the pod sent.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Db } from "../db/index.ts";
import { assertFence } from "../db/fence.ts";
import type { WorkspaceRow } from "../data/build/index.ts";
import { updateSession } from "../data/task/index.ts";
import { listEnvs, sessionEnvProblem } from "../build/envs.ts";
import { guardedApi, inClusterApi, type KubeApi } from "../build/kube-api.ts";
import { latestSeedFetch, recordNoFetch, recordNoMirror, seedFetchFailure, seedFetchIdle, seedFetchNeed, seedFetchSettled, startSeedFetch } from "../build/workspace-fetch.ts";
import { availableToolchains, isNodeToolchain, repoToolchain } from "../build/toolchain-choice.ts";
import { READY_FALLBACK_MS, READY_LIMIT_MS, SEED_LIMIT_MS, sourceBytes, withArchive } from "../build/workspace-launch.ts";
import { WakeWatch, wakeListening } from "../data/jobs/index.ts";
import { CloneIncompleteError, isCloneIncompleteText, missingObjects, type RepairFetch } from "../build/clone-repair.ts";
import { isSourceTooLargeText, sourceLimit, SourceTooLargeError } from "../build/source-limit.ts";
import {
  createWorkspace, describeHeader, endWorkspace, execWs, getWorkspace, ITEM_SESSION_WORKSPACE_OWNER, LIVE_STATES, reseedWorkspace, RESUME_TRIES, resumeWorkspace, workspacePod,
  type WorkspaceStateName,
} from "../build/workspaces.ts";
import { InfraError } from "../effects/infra.ts";
import { exec, fixupDir, Git } from "../github/git.ts";
import { commitIdentity } from "../github/identity.ts";
import { pipelineAccount } from "../github/pipeline-account.ts";
import { workspaceDiff } from "./diff.ts";
import { ownerOf } from "../owners.ts";
import type { GateInput, ItemSession, KindModule, SessionInput } from "./contract.ts";
import { cloneUpstreams, type UpstreamClones } from "./upstreams.ts";
import { PARK_RECHECK_MS, parkPoint, wakeKey } from "../runner/park.ts";
import { domainWrite } from "../db/domain-write.ts";
import { sessionWorkspaceDomain } from "../db/domains.ts";

export type Seed = ReturnType<KindModule["seed"]>;
/**
 * A ready workspace: its id (workspaces.id as text), its repo, the commit its tree was seeded at, and the dependency fetch and
 * upstream clones at that seed (absent when the workspace was not seeded in this call, or the repo depends on no tracked repo).
 */
export type WorkspaceRef = { id: string; repo: string; head: string; dependencies?: DependencyFetch; upstreams?: UpstreamClones };
/** A file the harness writes into the pod for the session (a CI log, the PR diff). */
export type InputFile = { path: string; text: string };
/**
 * The dependency fetch at seed: none needed (or it already ended well), needed but no crate mirror, started beside the model call
 * (its `seed` row), or ended in a failure (`note`, what the session is told).
 */
export type DependencyFetch = { state: "unchanged" } | { state: "no-mirror" } | { state: "started"; row: number; node?: true } | { state: "failed"; note: string };
/**
 * What the workspace calls need: the cluster, a log, and a clock for the ready wait. `stop` throws once the task the workspace is
 * for no longer runs (cancelled, superseded): the ready wait and the dependency fetch call it, so a stopped task gives back its
 * claimed run and its workspace slot at once.
 */
export type WorkspaceEnv = {
  db: Db; api: KubeApi; log: (line: string) => void; now?: () => number; pollMs?: number; stop?: () => Promise<void>;
  /** The size of the source at a commit as the source size limit measures it (default: src/build/workspace-launch.ts sourceBytes). */
  sourceBytes?: (repo: string, sha: string) => Promise<number>;
  /** How a repair of AutoCraft's clone fetches a commit (src/build/clone-repair.ts; default from GitHub). */
  repairFetch?: RepairFetch;
};

/**
 * A task run's own workspace across its job's ends: `own` is the workspace the run noted before (its job parked or restarted
 * before its first model call), which the run takes as made at its seed; `requested` notes a workspace on the run as soon as
 * it is requested, so the run's next job finds it while it starts.
 */
export type RunWorkspace = {
  own?: string | null; requested?: (id: string) => Promise<void>;
  /** The wake key of what the ready wait's `stop` checks (the task's stop, wakeKey.task): its wake ends the wait at once. */
  stopKey?: string;
};

/** A session's pod lives this long from its start; the session sweep (src/task/session.ts sweepSessions) ends sessions of stopped items sooner. */
export const SESSION_WORKSPACE_DEADLINE_SEC = 24 * 3600;
/** Where the harness places the session's inputs: below /work, outside /work/src, so they are never part of the diff. */
export const INPUT_DIR = "/work/inputs";
const SRC = "/work/src";
const SHA = /^[0-9a-f]{40}$/;
const short = (s: string) => s.slice(0, 8);

/** The cluster API, guarded by the database fence; a box that is not in the cluster has none (infra, layer cluster). */
export function clusterApi(db: Db): KubeApi {
  const api = inClusterApi();
  if (!api) throw new InfraError("cluster", "this process is not in the cluster, so it cannot reach a workspace");
  return guardedApi(api, () => assertFence(db));
}

/**
 * The environment item sessions run in: the one enabled kubernetes environment that is neither a warm producer nor confidential
 * (contributor code never runs where private security fixes do). None, or more than one: infra, layer workspace.
 */
export async function sessionEnv(db: Db): Promise<string> {
  const k = (await listEnvs(db)).filter((e) => e.kind === "kubernetes" && e.enabled && !e.confidential && !e.settings?.warmWriter);
  const problem = sessionEnvProblem(k.length);
  if (problem) throw new InfraError("workspace", problem);
  return k[0]!.id;
}

/**
 * A workspace ready at `seed.ref` for the session, recorded on the session as its workspace and head. The session's live one is
 * resumed when parked and reseeded at the seed, so every task starts from a clean tree (follow-up turns of a task keep theirs,
 * as they call this once); the reseed first waits for a seed fetch still running on the workspace, except one whose job has
 * exited, which it fails when it can release it (seedFetchSettled); otherwise it waits for that row too. A lost
 * one, or one whose reseed failed, is ended and made again once. A workspace that does not get
 * ready within the ready limit, or fails, is an infra failure of layer workspace. The run's `own` workspace (RunWorkspace), when it is
 * the session's live one at this seed, is taken as made: never reseeded, since nothing ran in its tree yet; a run woken before its
 * first call keeps the seed that workspace was requested at (requestedBase), which is what makes it this seed. A source over the repo's
 * size limit (src/build/source-limit.ts) throws SourceTooLargeError before a workspace is made or reseeded, and when the seed
 * refused it: no other workspace is made for it. So is a commit AutoCraft's clone lacks objects of that a repair of the clone did
 * not bring (CloneIncompleteError, src/build/clone-repair.ts): thrown by the size measure before a workspace is made, by the
 * reseed, and when the seed of a workspace made here failed on it and the clone still lacks them.
 */
export async function workspaceFor(db: Db, session: ItemSession, seed: Seed, env?: WorkspaceEnv, run: RunWorkspace = {}): Promise<WorkspaceRef> {
  const at = seed.ref;
  if (!at || !SHA.test(at)) throw new Error(`item session ${session.id}: the seed is not a commit (${seed.at} ${at ?? "none"})`);
  const e = env ?? { db, api: clusterApi(db), log: () => {} };
  const stop = e.stop ?? (async () => {});
  const now = e.now ?? Date.now;
  const repo = session.item.repo;
  const repair = e.repairFetch ? { fetch: e.repairFetch } : {};
  const measure = e.sourceBytes ?? ((r: string, sha: string) => sourceBytes(r, sha, repair));
  // A source over the repo's limit gets no workspace: SourceTooLargeError, which the run ends on (src/task/session.ts runTask).
  // A measure that fails leaves the check to the seed, which refuses the same source (src/build/workspace-launch.ts seed). A clone
  // that lacks objects of the commit after the measure's repair gets no workspace either: CloneIncompleteError, the run's end too.
  const sizeCheck = async (o: { failed?: true } = {}): Promise<void> => {
    let bytes: number;
    try {
      bytes = await measure(repo, at);
    } catch (err) {
      if (err instanceof CloneIncompleteError) throw err;
      e.log(`item session ${session.id}: the source at ${short(at)} could not be measured${o.failed ? "" : "; the seed checks it"}: ${(err as Error).message}`);
      return;
    }
    const limit = await sourceLimit(db, repo);
    if (bytes > limit.bytes) throw new SourceTooLargeError(repo, at, bytes, limit);
  };
  let made = false;
  const make = async (why: string | null): Promise<number> => {
    await sizeCheck();
    if (session.workspaceId !== null) await endWorkspace(db, Number(session.workspaceId), now());
    const envId = await sessionEnv(db);
    // Under the session's own domain, not the workspace slots' or the item's: the claim that started the run counted its slot as
    // an unplaced run, and this write moves that count to the workspace row and the session that holds it in one commit, so a
    // claim counting the slots meanwhile counts it once either way (src/item/facts.ts workspacePool). It writes no item core row.
    const id = await domainWrite(db, [sessionWorkspaceDomain(session.id)], "rows outside the session's workspace request", async () => {
      const w = await createWorkspace(db, { repo, baseSha: at, envId, limits: { deadlineSec: SESSION_WORKSPACE_DEADLINE_SEC }, owner: `${ITEM_SESSION_WORKSPACE_OWNER} ${session.id}` }, now());
      if (await updateSession(db, session.id, { workspaceId: String(w), head: at })) return w;
      await endWorkspace(db, w, now());
      throw new Error(`item session ${session.id} ended meanwhile`);
    });
    session.workspaceId = String(id);
    session.head = at;
    made = true;
    e.log(`item session ${session.id}: workspace ${id} requested on ${envId} at ${short(at)}${why ? ` (${why})` : ""}`);
    await run.requested?.(String(id));
    return id;
  };

  const cur = session.workspaceId !== null ? await getWorkspace(db, Number(session.workspaceId)) : undefined;
  const { usable, toolchain } = await takenAgain(db, repo, cur);
  let id = usable ? cur!.id : await make(!cur ? null : cur.toolchain !== toolchain && cur.repo === repo ? `workspace ${cur.id} was made in ${cur.toolchain}, the repo builds in ${toolchain}` : `workspace ${cur.id} was ${cur.state}`);
  // The run's own workspace: lost, a new one is made as for any session; ready, its tree is the seed's. A run woken before its
  // first call asks for it at the commit it was requested at (src/task/session.ts pinnedSeed), so a default branch that moved
  // meanwhile does not reseed its unused tree.
  let own = usable && run.own != null && run.own === String(cur!.id) && cur!.base_sha === at;
  if (own) {
    e.log(`item session ${session.id}: workspace ${cur!.id} goes on for the run that requested it (${cur!.state})`);
  }
  let seeded: { dependencies: DependencyFetch; upstreams?: UpstreamClones };
  // A seed fetch an earlier task left running on the workspace, in this process or another, ends before the reseed swaps its tree;
  // one whose job has exited loses its fetch pod and is failed instead.
  if (usable && !own) {
    await seedFetchSettled(db, id, {
      api: e.api, stop, now, log: (line) => e.log(`item session ${session.id}: ${line}`), ...(e.pollMs !== undefined && { pollMs: e.pollMs }),
      onWait: () => e.log(`item session ${session.id}: workspace ${id} waits for its seed fetch to end before the reseed`),
    });
  }
  for (;;) {
    const ready = await readyRow(e, id, { ...(run.stopKey && { keys: [run.stopKey] }) });
    // A workspace a stop ended reads as lost: the stop, never a new workspace.
    await stop();
    if ("lost" in ready) {
      // A seed refused for the source's size (the limit was lowered since the check, or the check could not measure): measured
      // again, it is the size's end while the source is still over the limit.
      if (made && isSourceTooLargeText(ready.lost)) await sizeCheck({ failed: true });
      // A seed that failed on objects AutoCraft's clone lacks after its repair: while the clone still lacks them, the run ends on
      // that, not on the workspace layer, and no other workspace is made for the same commit.
      if (made && isCloneIncompleteText(ready.lost)) await stillIncomplete(repo, at);
      if (made) throw new InfraError("workspace", ready.lost);
      own = false;
      id = await make(ready.lost);
      continue;
    }
    if (made || own) {
      seeded = await afterSeed(e, ready, at, seed.upstreams === true, true);
      break;
    }
    // The launcher's fetch of the workspace's seed may still run: the reseed replaces the tree under its install, so it ends first.
    // It runs in the launcher's process, which nothing here can stop.
    await seedFetchIdle(db, id, { ...(e.now && { now: e.now }), ...(e.pollMs !== undefined && { pollMs: e.pollMs }), stop });
    let r: Awaited<ReturnType<typeof reseedWorkspace>>;
    try {
      const reseed = (src: Parameters<typeof reseedWorkspace>[4]) => reseedWorkspace(db, e.api, id, at, src, SEED_LIMIT_MS, now);
      r = await withArchive(repo, at, await sourceLimit(db, repo), reseed, repair);
    } catch (err) {
      // A new workspace would refuse the same source, or fail on the same incomplete clone: the workspace stays as it is, and the
      // run ends on the size or the clone.
      if (err instanceof SourceTooLargeError || err instanceof CloneIncompleteError) throw err;
      r = { ok: false, outdated: false, reason: `ws reseed: ${(err as Error).message}` };
    }
    await stop();
    if (!r.ok) {
      id = await make(r.outdated ? `workspace ${id}'s helper cannot reseed (an older image)` : r.reason);
      continue;
    }
    if (!await updateSession(db, session.id, { workspaceId: String(id), head: at })) throw new Error(`item session ${session.id} ended meanwhile`);
    session.head = at;
    e.log(`item session ${session.id}: workspace ${id} reseeded at ${short(at)}`);
    seeded = await afterSeed(e, { ...ready, base_sha: at }, at, seed.upstreams === true);
    break;
  }
  return { id: String(id), repo, head: at, dependencies: seeded.dependencies, ...(seeded.upstreams && { upstreams: seeded.upstreams }) };
}

/**
 * Whether workspace row `cur` is taken again for a session of `repo`: the same repo, made in the toolchain the repo builds in now
 * (its image, its dependencies), live, and not parked past its resume tries. `toolchain`: the repo's now, null with no row.
 */
async function takenAgain(db: Db, repo: string, cur: WorkspaceRow | undefined): Promise<{ usable: boolean; toolchain: string | null }> {
  if (!cur) return { usable: false, toolchain: null };
  const toolchain = (await repoToolchain(db, repo, await availableToolchains(db, cur.env_id))).toolchain;
  const usable = cur.repo === repo && cur.toolchain === toolchain && LIVE_STATES.includes(cur.state as WorkspaceStateName) && !(cur.state === "parked" && cur.resume_tries >= RESUME_TRIES);
  return { usable, toolchain };
}

/**
 * The commit workspace `id` was requested at, when it is the session's workspace and workspaceFor would take it again: the base a
 * run woken before its first call keeps (src/task/session.ts pinnedSeed). Null when it is another, lost, or holds no commit.
 */
export async function requestedBase(db: Db, session: ItemSession, id: string): Promise<string | null> {
  if (session.workspaceId !== id) return null;
  const cur = await getWorkspace(db, Number(id));
  if (!cur || !(await takenAgain(db, session.item.repo, cur)).usable) return null;
  return cur.base_sha && SHA.test(cur.base_sha) ? cur.base_sha : null;
}

/** Throws CloneIncompleteError while AutoCraft's clone of `repo` lacks objects of the tree of `sha`; nothing when it cannot tell. */
async function stillIncomplete(repo: string, sha: string): Promise<void> {
  let missing: string[];
  try {
    const g = new Git(exec, fixupDir(), repo);
    await g.init();
    missing = await missingObjects(g, sha);
  } catch {
    return;
  }
  if (missing.length) throw new CloneIncompleteError(repo, sha, missing);
}

/** What a seeded tree gets, side by side: its crates when its lockfiles changed, and the upstream clones when the seed asks. */
async function afterSeed(e: WorkspaceEnv, w: WorkspaceRow, at: string, upstreams: boolean, asSeeded = false): Promise<{ dependencies: DependencyFetch; upstreams?: UpstreamClones }> {
  const [dependencies, clones] = await Promise.all([fetchIfNeeded(e, w, at, { asSeeded }), upstreams ? cloneUpstreams(e, w) : undefined]);
  return { dependencies, ...(clones && { upstreams: clones }) };
}

/**
 * The session's workspace `id` as its tree is, with no reseed: a try a restart cut off goes on in the tree its model call works
 * in. Resumed when parked. Null when it is not the session's workspace, or it is lost or will not be ready in time.
 */
export async function workspaceAsIs(db: Db, session: ItemSession, id: string, env?: WorkspaceEnv, row?: WorkspaceRow): Promise<WorkspaceRef | null> {
  if (session.workspaceId !== id || !session.head || !SHA.test(session.head)) return null;
  // A row read a moment ago (the run's wake, src/task/run-rows.ts) that is ready needs no second read, and no cluster API.
  if (row?.state === "ready" && Number(row.id) === Number(id)) return { id, repo: session.item.repo, head: session.head };
  const ready = await readyRow(env ?? { db, api: clusterApi(db), log: () => {} }, Number(id));
  return "lost" in ready ? null : { id, repo: session.item.repo, head: session.head };
}

/**
 * The ready row of workspace `id`, resuming it when parked; `lost` when it will not be ready in time. Each pass first calls the
 * env's stop check and logs a change of the workspace's state. A pass waits for the workspace's wake (it left its start,
 * src/data/build/workspaces.ts moveWorkspaces) or a wake of `keys` (the task's stop), with READY_FALLBACK_MS behind them; while
 * wakes do not reach the process it polls every `pollMs`. While the pod starts, a task run's job may park (src/runner/park.ts):
 * the workspace leaving its start wakes it, and its resumed run finds the session's workspace here again.
 */
async function readyRow(e: WorkspaceEnv, id: number, o: { park?: boolean; keys?: readonly string[] } = {}): Promise<WorkspaceRow | { lost: string }> {
  const now = e.now ?? Date.now;
  const until = now() + READY_LIMIT_MS;
  const park = o.park === false ? null : parkPoint([wakeKey.workspace(id)]);
  // Made before the first read, so a wake between a read and the next wait ends that wait at once.
  const watch = new WakeWatch(e.db, [wakeKey.workspace(id), ...(o.keys ?? [])]);
  let seen: string | null = null;
  try {
    for (;;) {
      await e.stop?.();
      const w = await getWorkspace(e.db, id);
      if (!w) return { lost: `workspace ${id} is gone` };
      if (w.state !== seen) {
        if (seen !== null) e.log(`workspace ${id}: ${w.state}`);
        seen = w.state;
      }
      if (w.state === "ready") return w;
      if (w.state === "parked" && !await resumeWorkspace(e.db, id, now())) return { lost: `workspace ${id} is parked and could not be resumed${w.error ? `: ${w.error}` : ""}` };
      if (!LIVE_STATES.includes(w.state as WorkspaceStateName)) return { lost: `workspace ${id} is ${w.state}${w.error ? `: ${w.error}` : ""}` };
      if (now() > until) return { lost: `workspace ${id} was not ready within ${Math.round(READY_LIMIT_MS / 60_000)} min (still ${w.state})` };
      await park?.(Math.min(until, now() + PARK_RECHECK_MS));
      // Never past the limit: a workspace that sends no wake is found lost at READY_LIMIT_MS, not a fallback later.
      await watch.wait(Math.min(wakeListening(e.db) ? READY_FALLBACK_MS : e.pollMs ?? 3000, until + 1 - now()));
    }
  } finally {
    watch.off();
  }
}

/**
 * Brings the session's workspace back before the harness runs something in it: the launcher parks it while the run waits on
 * something that does not use it (workspace_wait_park: a gate build task, a queued model call), so a step after such a wait (the
 * inputs before the next turn, the change read after a resumed job) finds it parked. The wait stays in the job's process: these
 * steps sit between journal stages, where a park would replay them. Infra (layer workspace) when it will not come back.
 */
async function usable(db: Db, api: KubeApi, id: number): Promise<void> {
  if ((await getWorkspace(db, id))?.state === "ready") return;
  const r = await readyRow({ db, api, log: () => {} }, id, { park: false });
  if ("lost" in r) throw new InfraError("workspace", r.lost);
}

/**
 * The dependency fetch of the tree at `at`. `asSeeded`: the tree is the one the launcher seeded the workspace with, which records
 * its fetch before the workspace counts as ready (src/build/workspace-launch.ts seed); its latest seed fetch row (the launcher's,
 * or the one this run started before a restart) is the tree's fetch, and no second fetch runs beside it. Otherwise (a reseed, or a
 * workspace seeded with no row) the fetch starts when seedFetchNeed asks for one: a Rust tree whose Cargo.lock files differ from
 * those of the warm version the target or CARGO_HOME came from, through the environment's crate mirror; a Node tree always, as it
 * has no warm version. It runs beside the model call (startSeedFetch): the session's tools that need the dependencies wait for it,
 * and a fetch that fails does not fail the task: the tool call that waited returns the failure, and the gate's checks on a build
 * pod, which can fetch, stay the check. A tree that needs no fetch, or that cannot be fetched for want of a crate mirror, records a
 * done or a failed no-mirror seed row (recordNoFetch, recordNoMirror), so the workspace's latest seed fetch row always follows the
 * current tree: the tools' missing-crates note and a later `asSeeded` call read this tree's state, not an earlier one's.
 */
export async function fetchIfNeeded(env: WorkspaceEnv, w: WorkspaceRow, at: string, o: { asSeeded?: boolean } = {}): Promise<DependencyFetch> {
  const db = env.db;
  const node = isNodeToolchain(w.toolchain);
  const last = o.asSeeded ? await latestSeedFetch(db, w.id) : null;
  if (last && !last.dropped) {
    if (last.noMirror) return { state: "no-mirror" };
    if (last.state === "running") return { state: "started", row: last.id, ...(node && { node: true }) };
    return last.state === "failed" ? { state: "failed", note: seedFetchFailure(last.output, node) } : { state: "unchanged" };
  }
  const need = await seedFetchNeed(db, w, at);
  if (need !== "fetch") {
    // The row says what this tree's crates are, so a row an earlier tree left (a no-mirror one) no longer speaks for it.
    await (need === "no-mirror" ? recordNoMirror : recordNoFetch)(db, w.id, SRC, { ...(env.now && { now: env.now }) });
    return { state: need };
  }
  await env.stop?.();
  const row = await startSeedFetch(db, env.api, w, SRC, { ...(env.now && { now: env.now }), log: (line) => env.log(`${line} at ${short(at)}`) });
  return { state: "started", row, ...(node && { node: true }) };
}

/** The pod path of the n-th CI log of a task: one file per failing check, so the session reads the whole log with its tools. */
export const ciLogPath = (n: number, check: string): string => `${INPUT_DIR}/ci/${n}-${check.replace(/[^A-Za-z0-9._-]+/g, "_").slice(0, 80)}.log`;
export const PR_DIFF_PATH = `${INPUT_DIR}/pr.diff`;
/** Where the default branch's maintainer documents are placed: the rules (AGENTS.md, stored as AGENTS.txt so no CLI loads it as memory) and the roadmap. */
export const REPO_DOCS_DIR = `${INPUT_DIR}/repo-docs`;
export const REPO_DOC_NAMES = ["AGENTS.txt", "ROADMAP.md"] as const;

/**
 * Writes the inputs into the pod: the files `files` names (CI logs, the PR diff), below INPUT_DIR. A transport failure is infra
 * (layer pod); a refused write is infra too (layer workspace): the session cannot work without its inputs.
 */
export async function placeInputs(db: Db, ws: WorkspaceRef, input: Pick<SessionInput, "task">, files: InputFile[] = [], api?: KubeApi): Promise<void> {
  if (!files.length) return;
  const a = api ?? clusterApi(db);
  await usable(db, a, Number(ws.id));
  // The pod is checked once for all the files.
  const { ns, pod } = await workspacePod(db, a, Number(ws.id));
  for (const f of files) {
    if (!f.path.startsWith(`${INPUT_DIR}/`)) throw new Error(`input ${f.path} is outside ${INPUT_DIR}`);
    const body = Buffer.from(f.text);
    const r = await execWs(db, a, Number(ws.id), ["put", f.path], { tool: "seed", args: { input: f.path, task: input.task.id, bytes: body.length }, stdin: body, timeoutMs: 120_000, touch: true, at: { ns, pod } });
    if (r.header?.kind !== "ok") throw new InfraError(r.transport ? "pod" : "workspace", `input ${f.path} could not be written: ${r.error ?? describeHeader(r.header)}`);
  }
}

/**
 * The shells that put /work/src back at commit `$1`: the first prints `changed` when the tree was not at `$1` (HEAD moved, tracked
 * changes or untracked files); the second drops tracked changes, a moved HEAD and untracked files (ignored files, build output
 * and installed dependencies stay). A lock a killed call left behind is removed first; nothing else runs in the tree meanwhile.
 */
const CHECK_SH = `set -e
rm -f .git/index.lock
if [ "$(git rev-parse HEAD)" != "$1" ] || ! git diff --quiet --no-ext-diff "$1" -- || [ -n "$(git ls-files --others --exclude-standard | head -n 1)" ]; then echo changed; fi`;
const RESET_SH = `set -e
rm -f .git/index.lock
git reset --quiet --hard "$1"
git clean -fdq`;

/**
 * Puts the workspace's tree back at `base`, dropping what calls changed in it, and says whether it had changed. `changed` runs
 * after the check and before the reset, so a restart between them still finds the change recorded. A transport failure is infra
 * (layer pod), any other failure infra on the workspace layer.
 */
export async function restoreTree(db: Db, ws: WorkspaceRef, base: string, api?: KubeApi, changed?: () => Promise<void>): Promise<boolean> {
  const a = api ?? clusterApi(db);
  await usable(db, a, Number(ws.id));
  const run = async (sh: string): Promise<string> => {
    const r = await execWs(db, a, Number(ws.id), ["run", "120", "--", "sh", "-c", sh, "restore", base], { tool: "restore", args: { base }, timeoutMs: 130_000 });
    if (r.header?.kind !== "status" || r.header.state !== "exited" || r.header.exit !== 0) {
      throw new InfraError(r.transport ? "pod" : "workspace", `the tree could not be put back at ${base.slice(0, 8)}: ${r.error ?? describeHeader(r.header)} ${r.output.trim().split("\n").pop()?.slice(0, 200) ?? ""}`.trim());
    }
    return r.output;
  };
  const was = /^changed$/m.test(await run(CHECK_SH));
  if (was) await changed?.();
  await run(RESET_SH);
  return was;
}

/** The commit the workspace's pod holds for its tree: the pod's git does not know the repository sha the archive was cut at. */
export async function podCommit(db: Db, ws: WorkspaceRef): Promise<string> {
  const row = await getWorkspace(db, Number(ws.id));
  if (!row?.base_commit) throw new InfraError("workspace", `workspace ${ws.id} has no base commit, so its tree cannot be put back`);
  return row.base_commit;
}

type DiffEntry = GateInput["diff"][number];
/**
 * The change read from the pod: the commit and its diff, or why the change cannot be taken: `unusable`, which the session is
 * told and can mend; `fails`, which no edit of the session mends, so the try fails with it.
 */
export type ReadChange = { commit: string; diff: GateInput["diff"] } | { unusable: string } | { fails: string };

/**
 * The session's change, read from the pod by the harness (the session's claims about it count for nothing): the tree's diff
 * against the commit it was seeded at, untracked files included, made into a commit on `base` in AutoCraft's own clone with
 * `message` and AutoCraft's commit identity, and the gate's diff computed from that commit in the clone. Null when the tree holds
 * no change. A workspace that is not ready, or a transport failure, is infra; a diff that is too large, is not text or does not
 * apply on `base` is `unusable`, a problem of the change.
 */
export async function readChange(db: Db, ws: WorkspaceRef, base: string, message = "AutoCraft change", api?: KubeApi): Promise<ReadChange | null> {
  const a = api ?? clusterApi(db);
  await usable(db, a, Number(ws.id));
  const r = await workspaceDiff(db, a, Number(ws.id), Date.now, "item-session");
  if (!r.ok) {
    if (r.change) return { unusable: r.reason };
    throw new InfraError(r.infra ? "pod" : "workspace", r.reason);
  }
  if (!r.diff.trim()) return null;
  const g = new Git(exec, fixupDir(), ws.repo);
  await g.init();
  const made = await commitOf(g, ws.repo, base, r.diff, message, await commitIdentity(db, ws.repo, () => pipelineAccount()));
  if ("unusable" in made) return made;
  return { commit: made.commit, diff: await commitDiff(g, base, made.commit) };
}

/** Whether AutoCraft's clone of `repo` holds `commit`: the clone lives on the pod's own disk, so a change made in another pod is not there. */
export async function hasChange(repo: string, commit: string): Promise<boolean> {
  const g = new Git(exec, fixupDir(), repo);
  await g.init();
  return (await g.git(["cat-file", "-e", `${commit}^{commit}`])).code === 0;
}

/** Applies `diff` on `base` in a scratch index of AutoCraft's clone and commits the tree; the clone fetches `base` when it lacks it. */
async function commitOf(g: Git, repo: string, base: string, diff: string, message: string, who: { name: string; email: string }): Promise<{ commit: string } | { unusable: string }> {
  if ((await g.git(["cat-file", "-e", `${base}^{commit}`])).code !== 0) {
    try {
      await g.must(["fetch", "--quiet", "--no-tags", "--no-recurse-submodules", "--no-write-fetch-head", `https://github.com/${ownerOf(repo)}/${repo}.git`, `+${base}:refs/item-session/base`]);
    } catch (e) {
      throw new InfraError("github", (e as Error).message);
    }
  }
  const dir = mkdtempSync(join(tmpdir(), "item-session-"));
  try {
    const env = { GIT_INDEX_FILE: join(dir, "index") };
    await g.must(["read-tree", base], { env });
    const applied = await g.git(["apply", "--cached", "--binary", "--whitespace=nowarn", "-"], { input: diff, env });
    if (applied.code !== 0) return { unusable: `the change does not apply on ${short(base)}: ${applied.stderr.trim().split("\n").pop() ?? `exit ${applied.code}`}` };
    const tree = (await g.must(["write-tree"], { env })).trim();
    return { commit: await g.commit(tree, base, message, who) };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** Raw diff statuses (renames off) as the gate's statuses: a type change (file to symlink, say) is a modification. */
const RAW_STATUS: Record<string, DiffEntry["status"]> = { A: "added", D: "deleted", M: "modified", T: "modified" };
/** A path git writes in a patch header as it is: printable ASCII without quote or backslash. */
const PLAIN_PATH = /^[\x20-\x21\x23-\x5b\x5d-\x7e]+$/;

/**
 * The diff of `commit` against `base` per file, computed in AutoCraft's clone (never read from the pod): path, status and modes
 * from `--raw -z`, so no path is parsed from patch text, and each file's section of the `--binary --full-index` patch. `mode` is
 * set only when the change gives the file a mode other than it had; a symlink is a file the change leaves with mode 120000.
 */
export async function commitDiff(g: Pick<Git, "must">, base: string, commit: string): Promise<DiffEntry[]> {
  const raw = (await g.must(["diff", "--raw", "-z", "--no-renames", "--no-abbrev", "--no-ext-diff", base, commit])).split("\0");
  const patch = await g.must(["diff", "--no-renames", "--binary", "--full-index", "--no-color", "--no-ext-diff", "--no-textconv", "--src-prefix=a/", "--dst-prefix=b/", base, commit]);
  const sections = patch.split(/^(?=diff --git )/m).filter((x) => x.startsWith("diff --git "));
  const out: DiffEntry[] = [];
  let at = 0;
  for (let i = 0; i + 1 < raw.length; i += 2) {
    const m = /^:(\d{6}) (\d{6}) [0-9a-f]+ [0-9a-f]+ ([ADMT])$/.exec(raw[i]!);
    const path = raw[i + 1]!;
    if (!m) throw new Error(`git diff --raw gave an entry it cannot read: ${JSON.stringify(raw[i]!.slice(0, 80))}`);
    const [, before, after, code] = m as unknown as [string, string, string, keyof typeof RAW_STATUS];
    const status = RAW_STATUS[code]!;
    // git writes a type change as two sections: the old file's deletion, then the new one's addition.
    const own = sections.slice(at, at += code === "T" ? 2 : 1);
    if (own.length !== (code === "T" ? 2 : 1) || (PLAIN_PATH.test(path) && !own.every((x) => x.startsWith(`diff --git a/${path} b/${path}\n`))))
      throw new Error(`the patch of ${base.slice(0, 8)}..${commit.slice(0, 8)} does not match its file list at ${JSON.stringify(path)}`);
    const text = own.join("");
    const mode = status === "added" || (status === "modified" && after !== before) ? after : undefined;
    out.push({
      path, status, patch: text,
      ...(mode !== undefined && { mode }),
      ...(status !== "deleted" && after === "120000" && { symlink: true }),
      ...((/^GIT binary patch$/m.test(text) || /^Binary files .* differ$/m.test(text)) && { binary: true }),
    });
  }
  if (at !== sections.length) throw new Error(`the patch of ${base.slice(0, 8)}..${commit.slice(0, 8)} has ${sections.length} sections for ${at} listed`);
  return out;
}

/** Ends the workspace; the launcher deletes its pod and volume. */
export async function releaseWorkspace(db: Db, ws: WorkspaceRef): Promise<void> {
  await endWorkspace(db, Number(ws.id));
}

/** The workspace pod seam: the real pods by default; a fake in the simulator and the session test. */
export type WorkspaceDeps = {
  /** `stop` throws once the task no longer runs; the ready wait calls it on every poll. */
  workspaceFor(db: Db, session: ItemSession, seed: Seed, stop?: () => Promise<void>, run?: RunWorkspace): Promise<WorkspaceRef>;
  /** The session's workspace as its tree is (`workspaceAsIs`); a fake without it has none to go on in. */
  workspaceAsIs?(db: Db, session: ItemSession, id: string, row?: WorkspaceRow): Promise<WorkspaceRef | null>;
  placeInputs(db: Db, ws: WorkspaceRef, input: SessionInput, files: InputFile[]): Promise<void>;
  /** The commit the pod's own git holds for the workspace's tree (its `base_commit`, not the repository sha it was archived from); throws an InfraError when there is none. A fake without it uses the seed's ref. */
  podCommit?(db: Db, ws: WorkspaceRef): Promise<string>;
  /** Puts the tree back at `base` (the pod's commit, podCommit) and says whether it had changed (restoreTree); a fake without it has a tree nothing changes. */
  restoreTree?(db: Db, ws: WorkspaceRef, base: string, changed?: () => Promise<void>): Promise<boolean>;
  readChange(db: Db, ws: WorkspaceRef, base: string, message: string): Promise<ReadChange | null>;
  /** Whether AutoCraft's clone of `repo` holds `commit` (a change readChange made, in this pod's clone); a fake without it holds every one. */
  hasChange?(repo: string, commit: string): Promise<boolean>;
  releaseWorkspace(db: Db, ws: WorkspaceRef): Promise<void>;
};
export const workspaceDeps: WorkspaceDeps = {
  workspaceFor: (db, s, seed, stop, run) => workspaceFor(db, s, seed, { db, api: clusterApi(db), log: (line) => console.log(line), ...(stop && { stop }) }, run),
  workspaceAsIs: (db, s, id, row) => workspaceAsIs(db, s, id, undefined, row),
  placeInputs: (db, ws, input, files) => placeInputs(db, ws, input, files),
  podCommit: (db, ws) => podCommit(db, ws),
  restoreTree: (db, ws, base, changed) => restoreTree(db, ws, base, undefined, changed),
  readChange: (db, ws, base, message) => readChange(db, ws, base, message),
  hasChange: (repo, commit) => hasChange(repo, commit),
  releaseWorkspace,
};
