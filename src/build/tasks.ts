// Build tasks: created by pipeline steps, claimed by workers that pull, run
// on the worker, and reported back. Everything a worker sends is stored as
// data; nothing here executes it, renders it or puts it in a prompt.
import { createHash } from "node:crypto";
import { currentJobId } from "../agents/call.ts";
import type { BuildSummary, BuildTask, BuildTaskDetail, Capabilities, Requires, SandboxEnv, TaskFilter, TaskPage, TaskResult, TaskStep } from "../../web/src/api/types.ts";
import {
  appendTaskLogs, cancelTasks, claimTasks, cloneTasks as cloneTaskRows, createTaskOnce as createTaskRowOnce, createTasks, loadInputTasks, loadJobStepTasks, moveTaskToJob, failQueuedTasks, finishTask as saveFinish, loadCancelIds, loadClaimInputs, loadConfidentialReadyAt, loadLogTails, loadMemorySummary, loadTaskDetail, loadTaskPage,
  loadTaskStates, loadTasks, loadWorkerTask, pruneTaskBatch, QueueFullError, reapStaleTasks, startTasks, StatusError, TaskAccessError, touchTasks, loseTasks,
  LOG_TAIL_BYTES, LOST_AFTER_MS, loadTaskSummary, MAX_CHUNK_BYTES, warmKeyOfRepo,
} from "../data/build/index.ts";
import type { ClaimInputs, EnvRecord, NewTask, TaskRecord, TaskState, Warm } from "../data/build/index.ts";
import { WARM_TOOLCHAINS } from "../data/build/index.ts";
import { readConfig, type Config } from "../data/control/index.ts";
import { loadRepos } from "../data/mirror/index.ts";
import { removeArtifactDirs } from "./artifacts.ts";
import { BuildError, envSettings } from "./envs.ts";
import { toolchainImage } from "./pods.ts";
import { chooseTasks, claimConfigKeys, satisfies, type ChooseOptions, type Chosen, type ClaimFit, type FitTask } from "./choose.ts";
import { knownOwners, slugOf } from "../owners.ts";
import { checkoutsOf, NO_GATE, type GateConfig } from "../worker/ext-checkouts.ts";
import { parseSourceOverLimit, SOURCE_MISSING, SOURCE_REFUSED } from "../worker/tarball.ts";
import { gateConfig } from "./gate-settings.ts";
import { sourceLimit, sourceLimits } from "./source-limit.ts";
import { autocraftVersion, warmMinInterval, WARM_PRODUCER_REV } from "./warm-queue.ts";
import type { Db } from "../db/index.ts";

export {
  ARTIFACT_KEEP_MS, CONFIDENTIAL_WAIT, KEEP_MS, LOG_TAIL_BYTES, LOST_AFTER_MS, MAX_ATTEMPTS, MAX_CHUNK_BYTES, MAX_LOG_BYTES, MAX_QUEUED, PRIVATE_STEPS, TERMINAL, WARM_STEP,
} from "../data/build/index.ts";
export type { MemRow, NewTask, Warm } from "../data/build/index.ts";
export type { ClaimFit, FitTask };
export { satisfies };

const SHA_RE = /^[0-9a-f]{40}$/;
const REPO_RE = /^[A-Za-z0-9._-]{1,100}$/;
const STEP_NAME_RE = /^[A-Za-z0-9 ._:-]{1,64}$/;
const GLOB_RE = /^[A-Za-z0-9._*?/{},-]{1,200}$/;
const nowIso = (): string => new Date().toISOString();

/** A warm-cache key for a repo name: a readable slug (at most 49 characters) and a hash of the lowercased name, so distinct names never share a key; always valid. */
export const warmKeyOf = warmKeyOfRepo;

/** Maps the data module's refusals to the status errors the API answers with. */
const mapped = (e: unknown): never => {
  if (e instanceof QueueFullError) throw new BuildError(429, e.message);
  if (e instanceof TaskAccessError || e instanceof StatusError) throw new BuildError(e.status, e.message);
  throw e;
};

export const MAX_PATCH_BYTES = 1024 * 1024;
const WARM_KEY_RE = /^[a-z0-9][a-z0-9-]{0,63}$/;

export function parseWarm(v: unknown): Warm {
  const o = v as Record<string, unknown> | null;
  if (!o || typeof o !== "object" || Array.isArray(o) || Object.keys(o).some((k) => k !== "key" && k !== "role")) throw new BuildError(400, "warm must be { key, role }");
  if (typeof o.key !== "string" || !WARM_KEY_RE.test(o.key)) throw new BuildError(400, "warm.key is not valid");
  if (o.role !== "use" && o.role !== "build") throw new BuildError(400, "warm.role must be use or build");
  return { key: o.key, role: o.role };
}

function parsePatch(v: unknown): string {
  if (typeof v !== "string" || v.length === 0) throw new BuildError(400, "patch must be a non-empty string");
  if (Buffer.byteLength(v) > MAX_PATCH_BYTES) throw new BuildError(400, "patch is larger than 1 MiB");
  if (v.includes("\0")) throw new BuildError(400, "patch must be text");
  return v;
}

export function parseRequires(v: unknown): Requires {
  if (v === undefined) return {};
  if (!v || typeof v !== "object" || Array.isArray(v)) throw new BuildError(400, "requires must be an object");
  const o = v as Record<string, unknown>;
  const out: Requires = {};
  for (const [k, x] of Object.entries(o)) {
    if (k === "os" && ["linux", "macos", "windows"].includes(x as string)) out.os = x as Capabilities["os"];
    else if (k === "arch" && ["x86_64", "aarch64"].includes(x as string)) out.arch = x as Capabilities["arch"];
    else if ((k === "display" || k === "gpu") && typeof x === "boolean") out[k] = x;
    else if ((k === "minMemGb" || k === "minDiskGb") && typeof x === "number" && x >= 0 && x <= 1e7) out[k] = x;
    else if (k === "toolchains" && Array.isArray(x) && x.length <= 40 && x.every((t) => typeof t === "string" && /^[A-Za-z0-9][A-Za-z0-9._+-]{0,39}$/.test(t))) out.toolchains = x as string[];
    else if (k === "services" && Array.isArray(x) && x.every((v) => v === "postgres")) out.services = [...new Set(x as string[])];
    else throw new BuildError(400, `requires.${k} is not valid`);
  }
  return out;
}

/** The longest argument a step may have: a Node fetch carries its source check (SOURCE_CHECK_JS) inline. */
const CMD_ARG_MAX = 32_768;

const PARALLEL_RE = /^[a-z0-9][a-z0-9-]{0,31}$/;

export function parsePlan(v: unknown): TaskStep[] {
  if (!Array.isArray(v) || v.length < 1 || v.length > 20) throw new BuildError(400, "plan must list 1 to 20 steps");
  const plan = v.map((s, i): TaskStep => {
    const o = s as Record<string, unknown> | null;
    const where = `plan[${i}]`;
    if (!o || typeof o !== "object") throw new BuildError(400, `${where} must be an object`);
    if (typeof o.name !== "string" || !STEP_NAME_RE.test(o.name)) throw new BuildError(400, `${where}.name is not valid`);
    if (!Array.isArray(o.cmd) || o.cmd.length < 1 || o.cmd.length > 64 || o.cmd.some((a) => typeof a !== "string" || a.length > CMD_ARG_MAX || a.includes("\0"))) throw new BuildError(400, `${where}.cmd must be 1 to 64 strings`);
    if (o.network !== "fetch" && o.network !== "none" && o.network !== "mirror") throw new BuildError(400, `${where}.network must be fetch, none or mirror`);
    if (typeof o.timeoutSec !== "number" || !Number.isInteger(o.timeoutSec) || o.timeoutSec < 1 || o.timeoutSec > 7200) throw new BuildError(400, `${where}.timeoutSec must be 1 to 7200`);
    const step: TaskStep = { name: o.name, cmd: o.cmd as string[], network: o.network, timeoutSec: o.timeoutSec };
    if (o.artifacts !== undefined) {
      if (!Array.isArray(o.artifacts) || o.artifacts.length > 20 || o.artifacts.some((g) => typeof g !== "string" || !GLOB_RE.test(g) || g.startsWith("/") || g.split("/").includes(".."))) throw new BuildError(400, `${where}.artifacts must be up to 20 relative globs`);
      step.artifacts = o.artifacts as string[];
    }
    if (o.bare !== undefined) {
      if (typeof o.bare !== "boolean") throw new BuildError(400, `${where}.bare must be a boolean`);
      if (o.bare) step.bare = true;
    }
    if (o.postgres !== undefined) {
      if (typeof o.postgres !== "boolean") throw new BuildError(400, `${where}.postgres must be a boolean`);
      if (o.postgres) step.postgres = true;
    }
    if (o.cpuFromRequest !== undefined) {
      if (typeof o.cpuFromRequest !== "boolean") throw new BuildError(400, `${where}.cpuFromRequest must be a boolean`);
      if (o.cpuFromRequest) step.cpuFromRequest = true;
    }
    if (o.parallel !== undefined) {
      if (typeof o.parallel !== "string" || !PARALLEL_RE.test(o.parallel)) throw new BuildError(400, `${where}.parallel must be a short key (a-z, 0-9, -)`);
      step.parallel = o.parallel;
    }
    return step;
  });
  // A parallel run is consecutive offline steps: the steps of one pod's regular containers (src/build/pods.ts stepPod).
  plan.forEach((s, i) => {
    if (s.parallel === undefined) return;
    if (s.network !== "none") throw new BuildError(400, `plan[${i}].parallel is only for offline steps (network none)`);
    if (i > 0 && plan[i - 1]!.parallel !== s.parallel && plan.slice(0, i - 1).some((x) => x.parallel === s.parallel)) {
      throw new BuildError(400, `plan[${i}].parallel: the steps of a parallel run must be consecutive`);
    }
  });
  return plan;
}

/** Checks a task a pipeline step or the CLI queues; the source is fetched by sha, so it must be a full commit id. */
function checked(t: NewTask): NewTask {
  if (typeof t.step !== "string" || !/^[a-z][a-z0-9-]{0,39}$/.test(t.step)) throw new BuildError(400, "step is not valid");
  if (typeof t.repo !== "string" || !REPO_RE.test(t.repo)) throw new BuildError(400, "repo is not valid");
  if (!SHA_RE.test(t.headSha)) throw new BuildError(400, "headSha must be a full lowercase commit id");
  if (t.baseSha != null && !SHA_RE.test(t.baseSha)) throw new BuildError(400, "baseSha must be a full lowercase commit id");
  if (t.number != null && (!Number.isInteger(t.number) || t.number < 1)) throw new BuildError(400, "number is not valid");
  const priority = t.priority ?? 0;
  if (!Number.isInteger(priority) || priority < -100 || priority > 100) throw new BuildError(400, "priority must be -100 to 100");
  const plan = parsePlan(t.plan);
  const requires = parseRequires(t.requires);
  // A step's service is a requirement of the task, so only an environment that provides it claims the task.
  if (plan.some((s) => s.postgres) && !requires.services?.includes("postgres")) requires.services = [...(requires.services ?? []), "postgres"];
  return {
    ...t, jobId: t.jobId ?? currentJobId(), priority, requires, plan,
    ...(t.patch === undefined ? {} : { patch: parsePatch(t.patch) }), ...(t.warm === undefined ? {} : { warm: parseWarm(t.warm) }),
  };
}

/** Queues tasks; the whole set is refused (429) when the queue would pass MAX_QUEUED. Returns the ids in order. */
export async function createTaskSet(db: Db, ts: NewTask[]): Promise<number[]> {
  const rows = ts.map(checked);
  return await createTasks(db, rows).catch(mapped);
}

/** Queues a task. Used by pipeline steps and the CLI. */
export async function createTask(db: Db, t: NewTask): Promise<number> {
  return (await createTaskSet(db, [t]))[0]!;
}

/**
 * A finished task stays reusable this long after its end (createTaskOnce): long enough for a restarted run to come back to it,
 * well inside ARTIFACT_KEEP_MS, so its artifacts and logs are still there to read.
 */
export const REUSE_ENDED_MS = 24 * 3600_000;

/**
 * A task's whole input, hashed: step, repo, item, head and base commits, requirements, plan, warm role and the patch. Two tasks
 * with one key run the same steps on the same tree. Of a checked task (checked), so equal inputs written differently match.
 */
export function inputKeyOf(t: NewTask): string {
  const h = createHash("sha256").update(JSON.stringify([t.step, t.repo, t.number ?? null, t.headSha, t.baseSha ?? null, t.requires ?? {}, t.plan, t.warm ?? null]));
  return h.update("\0").update(t.patch ?? "").digest("hex");
}

/**
 * Queues a task unless one of the same input (inputKeyOf) is there to wait for, and returns that task's id instead:
 * - one the running job queued or took over whose input differs at most in the default-branch head (the environment's
 *   definition, which moves while the job waits): while it is open; and with `own`, after it ended (done, failed or lost, within
 *   REUSE_ENDED_MS) before `own.endedBefore`, is not in `own.read`, and no one read it but `own.stage` (build_tasks.read_by):
 *   the job's run resumed from its park on the task (src/runner/park.ts), or from a restart, and reads the result it waited for,
 *   as the wait in its process would have, also when the gate stage it resumes had read it before;
 * - else one that is open, which becomes the running job's;
 * - else one that finished its steps within REUSE_ENDED_MS and that `passed` reads as a clear pass.
 * A cancelled task, a task whose result the run read, and another job's failed or lost task are never reused. Finding a task
 * takes only row locks; a full queue refuses (429) only a new task.
 */
export async function createTaskOnce(db: Db, t: NewTask, passed: (id: number) => Promise<boolean>, own?: { endedBefore: string; read: ReadonlySet<number>; stage: string | null }): Promise<{ id: number; reused: boolean }> {
  const row = checked(t);
  const inputKey = inputKeyOf(row);
  const since = new Date(Date.now() - REUSE_ENDED_MS).toISOString();
  const jobId = row.jobId ?? null;
  if (jobId !== null) {
    for (const e of await loadJobStepTasks(db, jobId, row, since)) {
      if (e.inputKey === null || (e.inputKey !== inputKey && e.inputKey !== inputKeyOf({ ...row, baseSha: e.baseSha }))) continue;
      const unread = own && !own.read.has(e.id) && (e.readBy === null || (own.stage !== null && e.readBy === own.stage));
      if (e.open || (own && unread && e.state !== "cancelled" && e.endedAt !== null && e.endedAt < own.endedBefore)) return { id: e.id, reused: true };
    }
  }
  const earlier = await loadInputTasks(db, inputKey, since);
  const open = earlier.find((e) => e.open);
  if (open) {
    if (jobId !== null && open.jobId !== jobId) await moveTaskToJob(db, open.id, jobId);
    return { id: open.id, reused: true };
  }
  for (const e of earlier) if (await passed(e.id)) return { id: e.id, reused: true };
  return await createTaskRowOnce(db, { ...row, inputKey }).catch(mapped);
}

/** Queues a copy of each task under the running job; the whole set is refused (429) when the queue is full. Returns the new id per source id. */
export async function cloneTasks(db: Db, ids: number[]): Promise<Map<number, number>> {
  return await cloneTaskRows(db, ids, currentJobId()).catch(mapped);
}

/** Queues a copy of task `id`. */
export async function cloneTask(db: Db, id: number): Promise<number> {
  return (await cloneTasks(db, [id])).get(id)!;
}

/**
 * `sourceMaxBytes`: the repo's source size limit (src/build/source-limit.ts), which the worker's unpack of the source keeps to;
 * `sourceSetting`: the setting it comes from, which a refusal over it names. `source: "clone"`: the repo is not public, so the
 * worker reads the source from AutoCraft's clone with its key (src/build/clone-source.ts) instead of downloading `sourceUrl`,
 * which is still sent for a worker of an earlier release.
 */
export type ClaimedTask = { id: number; repo: string; headSha: string; baseSha: string | null; requires: Requires; plan: TaskStep[]; sourceUrl: string; source?: "clone"; sourceMaxBytes: number; sourceSetting: string; owners: Record<string, string>; gateConfig: GateConfig; patch?: string; warm?: Warm };
export type ClaimResult = { tasks: ClaimedTask[]; cancel: number[] };

/**
 * Ids of this environment's tasks that an operator cancelled and whose containers the worker may still be running.
 * A cancel ends the task at once; the worker kills its containers and does not report back, so the id is
 * repeated for LOST_AFTER_MS after the cancel.
 */
export async function cancelIds(db: Db, envId: string): Promise<number[]> {
  return await loadCancelIds(db, envId, new Date(Date.now() - LOST_AFTER_MS).toISOString());
}

const sourceUrl = (repo: string, head: string): string => `https://codeload.github.com/${slugOf(repo)}/tar.gz/${head}`;

/**
 * How a build task of a repo with this stored visibility gets its source: `clone`, from AutoCraft's clone (src/build/clone-source.ts),
 * unless the repo is stored as public, whose source the anonymous download reads; GitHub answers that download with a 404 for every
 * commit of a repo that is not public. A repo with no stored visibility takes the clone, which reads any repo.
 */
export const cloneSourceOf = (visibility: string | null | undefined): "clone" | undefined => (visibility?.toLowerCase() === "public" ? undefined : "clone");

/** Of `repos`, those whose build tasks take a clone source (cloneSourceOf), in one read. */
export async function cloneSourceRepos(db: Db, repos: readonly string[]): Promise<Set<string>> {
  const names = [...new Set(repos)];
  if (!names.length) return new Set();
  const rows = await loadRepos(db, { names, all: true });
  return new Set(names.filter((r) => cloneSourceOf(rows.get(r)?.visibility) === "clone"));
}

/**
 * A build task's source (the commit at `headSha`, which its patch is applied on) refused for good, and what the build layer said.
 * `missing`: GitHub has no such commit (SOURCE_MISSING): the anonymous download of a public repo's found none, or AutoCraft's clone
 * of a repo that is not public could not fetch it (src/build/clone-source.ts); otherwise the tree broke the unpack rules or limits. `size`: the tree was over its unpack limit (sourceOverLimitText),
 * with the lower bound of its size the unpack counted, the limit and the setting that gives it. `main`: the task's `baseSha`, the
 * default branch's head when the task was queued.
 */
export type SourceRefusal = { commit: string; detail: string; missing: boolean; size?: SourceOverLimitSize; main?: string };
/** A tree over its unpack limit: more than `bytes` (always above `limitBytes`), against the limit `setting` gives. */
export type SourceOverLimitSize = { bytes: number; limitBytes: number; setting: string };

/**
 * Why the build layer refused a task's source for good (its summary begins SOURCE_REFUSED: GitHub has no such commit, or its tree
 * breaks the unpack rules), when the task ended before any step ran; null for any other end. A failed or cut-short download is
 * no refusal. The source is the commit alone: a patch the task could not apply is reported apart.
 */
export function sourceRefusalOf(t: Pick<TaskRecord, "headSha" | "results" | "summary"> & Partial<Pick<TaskRecord, "baseSha">>): SourceRefusal | null {
  if (t.results.length || !t.summary?.startsWith(SOURCE_REFUSED)) return null;
  const detail = t.summary.slice(SOURCE_REFUSED.length).trim();
  const size = parseSourceOverLimit(detail);
  return { commit: t.headSha, detail, missing: detail.startsWith(SOURCE_MISSING), ...(size && { size }), ...(t.baseSha && { main: t.baseSha }) };
}

/**
 * What an environment with `free` slots would claim now, and the tasks no environment can run (their `fail` summaries): the
 * oldest of the highest priority whose requirements it meets, at most min(free, its slots minus the tasks it is running). A
 * disabled, paused or unreported environment gets none. Claims nothing: `claim` and the pod launcher write the picks.
 * With `fit`, its slots are only the ceiling (not the slots it reported) and `fit` decides each task; `hold` and `holdAfterMs`
 * hold room for the head that did not fit (chooseTasks), which comes back as `head`.
 */
export async function pickTasks(
  db: Db, envId: string, free: number, nowMs: number,
  o: {
    fit?: ClaimFit; hold?: ChooseOptions["hold"]; holdAfterMs?: number; warm?: { version: string; rev: number; image: string | null }; inputs?: ClaimInputs; config?: Config;
    warmMinIntervalMinutes?: number;
    /** Also look for the tasks whose worker stopped answering (ClaimInputs.stale). */
    stale?: boolean;
  } = {},
): Promise<{ inputs: ClaimInputs } & Chosen> {
  // A warm writer's claim reads the warm facts of its toolchain image, decided from the environment the inputs read.
  const warmOf = (env: EnvRecord | null) => {
    const s = env?.kind === "kubernetes" ? envSettings(env) : null;
    return s?.warmWriter ? { version: autocraftVersion(), rev: WARM_PRODUCER_REV, image: toolchainImage(s, [...WARM_TOOLCHAINS]) } : undefined;
  };
  const read = o.inputs ?? await loadClaimInputs(db, envId, nowMs, o.warm ?? warmOf, { ...(o.stale && { stale: true }) });
  const [config, warmMinIntervalMinutes] = await db.together(() => Promise.all([
    o.config ?? readConfig(db, claimConfigKeys(read)),
    o.warmMinIntervalMinutes ?? warmMinInterval(db),
  ]));
  const out = await chooseTasks(read, { free, nowMs, fit: o.fit, hold: o.hold, holdAfterMs: o.holdAfterMs, config, warmMinIntervalMinutes });
  return { inputs: read, ...out };
}

/**
 * Hands out queued tasks to an environment that has `free` slots (see pickTasks). The picks are claimed with a compare-and-set, so
 * two environments never get the same task.
 */
export async function claim(db: Db, envId: string, free: number, nowMs: number = Date.now(), fit?: ClaimFit): Promise<ClaimResult> {
  // The tasks whose worker stopped answering are lost first (reapLost), read with the claim's inputs; the pick is made again after.
  let chosen = await pickTasks(db, envId, free, nowMs, { fit, stale: true });
  if (chosen.inputs.stale?.length) {
    await reapLost(db, nowMs, chosen.inputs.stale);
    chosen = await pickTasks(db, envId, free, nowMs, { fit });
  }
  const { picks, failed, inputs } = chosen;
  const at = new Date(nowMs).toISOString();
  if (failed.length) await failQueuedTasks(db, failed, at);
  const won = new Set(picks.length ? await claimTasks(db, envId, picks, at) : []);
  const repoOf = new Map(inputs.candidates.map((t) => [t.id, t.repo]));
  const repos = [...new Set([...won].flatMap((id) => repoOf.get(id) ?? []))];
  // What the claimed tasks need, and the tasks to cancel, in one wave.
  const [records, gate, limits, clone, cancel] = await db.together(() => Promise.all([
    won.size ? loadTasks(db, [...won], { patch: true }) : Promise.resolve(new Map<number, TaskRecord>()),
    won.size ? gateConfig(db) : Promise.resolve(NO_GATE),
    sourceLimits(db, repos), cloneSourceRepos(db, repos), cancelIds(db, envId),
  ]));
  const tasks = picks.flatMap((p): ClaimedTask[] => {
    const t = records.get(p.id);
    return t && won.has(p.id) ? [{
      id: t.id, repo: t.repo, headSha: t.headSha, baseSha: t.baseSha, requires: t.requires, plan: t.plan, sourceUrl: sourceUrl(t.repo, t.headSha), ...(clone.has(t.repo) && { source: "clone" as const }),
      sourceMaxBytes: limits.get(t.repo)!.bytes, sourceSetting: limits.get(t.repo)!.setting, owners: knownOwners(), gateConfig: gate,
      ...(t.patch ? { patch: t.patch } : {}), ...(t.warmKey && t.warmRole ? { warm: { key: t.warmKey, role: t.warmRole } } : {}),
    }] : [];
  });
  return { tasks, cancel };
}

const removeFiles = async (r: { files: number[] }): Promise<void> => await removeArtifactDirs(r.files);

/** Tasks without a heartbeat for LOST_AFTER_MS: requeued once, then failed; a cancelled one is just cancelled. Returns how many were handled. */
export async function reapLost(db: Db, nowMs: number = Date.now(), seen?: number[]): Promise<number> {
  const r = await reapStaleTasks(db, nowMs, seen);
  await removeFiles(r);
  return r.lost;
}

/**
 * A claimed or running task whose worker or pod is gone: requeued when it has a claim left and nobody cancelled it,
 * else failed with `reason` (or cancelled with `cancelled`). Its artifacts go; a requeued task also loses its log.
 */
export async function loseTask(db: Db, id: number, reason: string, cancelled = "Cancelled; the worker stopped answering.", nowMs: number = Date.now()): Promise<void> {
  await removeFiles(await loseTasks(db, [{ id, reason, cancelled }], nowMs));
}

/**
 * What a build pod's API containers need of their task: the source to fetch and the largest tree it may unpack to (the repo's source
 * size limit, src/build/source-limit.ts) with the setting it comes from, the patch, and each step's name and artifact patterns.
 * `source: "clone"`: the task stage reads the source from AutoCraft's clone with the pod key (src/build/clone-source.ts) and the
 * source stage unpacks it; otherwise the source stage downloads `sourceUrl`.
 */
export type PodTask = {
  id: number; repo: string; headSha: string; baseSha: string | null; sourceUrl: string; source?: "clone"; sourceMaxBytes: number; sourceSetting: string; owners: Record<string, string>; gateConfig: GateConfig; patch?: string; steps: { name: string; artifacts: string[] }[];
  /** A warm producer's task (step `warm`): its source pod also reports the CI gate's warm-command. */
  warm?: true;
};

export async function podTask(db: Db, envId: string, id: number): Promise<PodTask> {
  const [t, gate] = await Promise.all([loadWorkerTask(db, envId, id, { patch: true }).catch(mapped), gateConfig(db)]);
  const [limit, clone] = await Promise.all([sourceLimit(db, t.repo), cloneSourceRepos(db, [t.repo])]);
  return {
    id: t.id, repo: t.repo, headSha: t.headSha, baseSha: t.baseSha, sourceUrl: sourceUrl(t.repo, t.headSha), ...(clone.has(t.repo) && { source: "clone" as const }), sourceMaxBytes: limit.bytes, sourceSetting: limit.setting, owners: knownOwners(), gateConfig: gate,
    ...(t.patch ? { patch: t.patch } : {}),
    steps: t.plan.map((s) => ({ name: s.name, artifacts: s.artifacts ?? [] })),
    ...(t.step === "warm" ? { warm: true as const } : {}),
  };
}

/** The task when it is running on this environment, else a 404 or 409. */
export const ownedTask = async (db: Db, envId: string, id: number): Promise<TaskRecord> => await loadWorkerTask(db, envId, id).catch(mapped);

export async function startTask(db: Db, envId: string, id: number): Promise<{ cancel: number[] }> {
  const r = await startTasks(db, envId, [id], nowIso());
  if (!r.started.includes(id)) await ownedTask(db, envId, id);
  return { cancel: r.cancel };
}

export async function heartbeat(db: Db, envId: string, id: number): Promise<{ cancel: number[] }> {
  if (await touchTasks(db, envId, [id], nowIso()) === 0) {
    const prior = (await loadTaskStates(db, [id])).get(id);
    const t = prior ? (await loadTasks(db, [id])).get(id) : undefined;
    if (!(t?.envId === envId && t.state === "cancelled")) await ownedTask(db, envId, id);
  }
  return { cancel: await cancelIds(db, envId) };
}

const cleanLine = (s: unknown, max: number): string | null =>
  typeof s === "string" ? s.replace(/[\u0000-\u001f\u007f]+/g, " ").trim().slice(0, max) || null : null;

/** Appends a log chunk; past the per-task cap the rest is dropped with a marker. */
export async function appendLog(db: Db, envId: string, id: number, step: unknown, chunk: unknown): Promise<{ truncated: boolean }> {
  if (typeof chunk !== "string") throw new BuildError(400, "chunk must be text");
  if (Buffer.byteLength(chunk) > MAX_CHUNK_BYTES) throw new BuildError(413, "a log chunk is at most 64 KB");
  const r = await appendTaskLogs(db, envId, id, cleanLine(step, 64) ?? "", [chunk]).catch(mapped);
  return { truncated: r.truncated };
}

export function parseResults(v: unknown): TaskResult[] {
  if (!Array.isArray(v) || v.length > 40) throw new BuildError(400, "results must be a list of at most 40 entries");
  return v.map((r, i) => {
    const o = r as Record<string, unknown> | null;
    if (!o || typeof o !== "object") throw new BuildError(400, `results[${i}] must be an object`);
    const step = cleanLine(o.step, 64);
    const code = o.exitCode;
    const ms = o.durationMs;
    if (!step || (code !== null && (typeof code !== "number" || !Number.isInteger(code))) || typeof ms !== "number" || !Number.isFinite(ms) || ms < 0 || typeof o.timedOut !== "boolean") {
      throw new BuildError(400, `results[${i}] is not valid`);
    }
    const mem = o.peakMemBytes;
    const peakMemBytes = typeof mem === "number" && Number.isFinite(mem) && mem >= 0 ? Math.round(mem) : undefined;
    const cpu = o.cpuMs;
    const cpuMs = typeof cpu === "number" && Number.isFinite(cpu) && cpu > 0 ? Math.round(cpu) : undefined;
    return { step, exitCode: code as number | null, durationMs: Math.round(ms), timedOut: o.timedOut, ...(peakMemBytes !== undefined ? { peakMemBytes } : {}), ...(cpuMs !== undefined ? { cpuMs } : {}), ...(typeof o.oomKilled === "boolean" ? { oomKilled: o.oomKilled } : {}) };
  });
}

const IMAGE_RE = /^[A-Za-z0-9][A-Za-z0-9._\-/:@]{0,299}$/;
const PKG_RE = /^[a-z0-9][a-z0-9+.-]{0,99}$/;

/** The environment a worker reports for a task: image, packages and the extra checkouts' commits (a worker of an earlier release reports them as fields of their own). */
export function parseSandboxEnv(v: unknown): SandboxEnv | null {
  if (v === undefined || v === null) return null;
  const o = v as Record<string, unknown>;
  if (typeof v !== "object" || Array.isArray(v)) throw new BuildError(400, "environment must be an object");
  const checkouts = checkoutsOf(o);
  if (!checkouts) throw new BuildError(400, "environment.checkouts is not valid");
  if (typeof o.image !== "string" || !IMAGE_RE.test(o.image) || typeof o.baseImage !== "string" || !IMAGE_RE.test(o.baseImage)) throw new BuildError(400, "environment images are not valid");
  if (!Array.isArray(o.packages) || o.packages.length > 100 || o.packages.some((p) => typeof p !== "string" || !PKG_RE.test(p))) throw new BuildError(400, "environment.packages is not valid");
  return { image: o.image, baseImage: o.baseImage, packages: o.packages as string[], checkouts: checkouts.map((c) => ({ repo: c.repo, ref: c.ref })) };
}

/** The worker's last word: done when every step exited 0, cancelled when an operator asked, else failed. */
export async function finishTask(db: Db, envId: string, id: number, body: unknown): Promise<{ state: TaskState }> {
  if (!body || typeof body !== "object" || Array.isArray(body)) throw new BuildError(400, "the body must be a JSON object");
  const o = body as Record<string, unknown>;
  const results = parseResults(o.results);
  const summary = cleanLine(o.summary, 500);
  const sandbox = parseSandboxEnv(o.environment);
  // `failed`: the runner stopped the task for a reason no step result shows (a phase before or after the steps).
  return await saveFinish(db, envId, id, { results, summary, sandbox, failed: o.failed === true }).catch(mapped);
}

const scopeOf = (hidden: string[], staff: boolean) => ({ hiddenRepos: hidden, staff });

/** Cancels a task at once. An active one stays listed in its worker's claim and heartbeat responses for two minutes, so the worker kills it. */
export async function cancelTask(db: Db, id: unknown, by: string): Promise<BuildTask> {
  const n = typeof id === "number" ? id : Number(id);
  const r = Number.isInteger(n) ? (await cancelTasks(db, { ids: [n] }, by))[0] : undefined;
  if (!r || r.result === "missing") throw new BuildError(404, "no such task");
  if (r.result === "already") throw new BuildError(409, `the task is already ${r.was}`);
  return (await getTask(db, n))!;
}

// ---- reading -----------------------------------------------------------------

/** One task with its artifacts, batch and shown item (all repos, staff view). */
export async function getTask(db: Db, id: number): Promise<BuildTask | null> {
  return await loadTaskDetail(db, id, scopeOf([], true));
}

/** The last bytes of the log, from whole chunks. */
export async function logTail(db: Db, id: number): Promise<{ text: string; bytes: number; truncated: boolean }> {
  return (await loadLogTails(db, [{ id }], { maxBytes: LOG_TAIL_BYTES })).get(id) ?? { text: "", bytes: 0, truncated: false };
}

export async function getTaskDetail(db: Db, id: number): Promise<BuildTaskDetail | null> {
  return await loadTaskDetail(db, id, scopeOf([], true));
}

/** The last 2,500 bytes of the failing step's log of a finished task. */
export async function failureTail(db: Db, taskId: number, step: string): Promise<string> {
  const tail = (await loadLogTails(db, [{ id: taskId, step }], { maxBytes: 2500, maxChunks: 40 })).get(taskId);
  return (tail?.text ?? "").slice(-2500);
}

/**
 * Since when the private tasks can be claimed: the earliest first worker call of an enabled confidential environment
 * after its flag (or the environment) was turned on; null while none has called since.
 */
export const confidentialReadyAt = async (db: Db): Promise<number | null> => await loadConfidentialReadyAt(db);

/** When a private task's build limit starts: when it was queued, or when a confidential environment could first take it. null: it waits for one. */
export async function privateClockStart(db: Db, queuedAt: string): Promise<number | null> {
  const ready = await confidentialReadyAt(db);
  return ready === null ? null : Math.max(Date.parse(queuedAt), ready);
}

/** `step IN (PRIVATE_STEPS)` as an expression on the step in `col`; `eb.not(...)` for NOT IN. */
export { privateStepExpr } from "../data/build/index.ts";

/** Newest first, keyset-paged by id. `hidden` repos are left out, and the security fix's tasks unless `staff`. */
export async function listTasks(db: Db, f: TaskFilter, hidden: string[] = [], staff = true): Promise<TaskPage> {
  return await loadTaskPage(db, f, scopeOf(hidden, staff)).catch(mapped);
}

export type { BuildSummary };
/** Queued and running tasks and the slots left, over all enabled environments (the flowchart's Verify node). */
export async function summary(db: Db, hidden: string[] = [], staff = true): Promise<BuildSummary> {
  return await loadTaskSummary(db, scopeOf(hidden, staff));
}

/** Drops the artifacts of tasks that ended more than ARTIFACT_KEEP_MS ago, and deletes tasks that ended more than KEEP_MS ago with their logs. Returns the count of deleted tasks. */
export async function pruneTasks(db: Db, nowMs: number = Date.now()): Promise<number> {
  let n = 0;
  for (;;) {
    const r = await pruneTaskBatch(db, { nowMs });
    await removeArtifactDirs(r.artifactIds);
    n += r.deleted.length;
    if (!r.artifactIds.length && !r.deleted.length) return n;
  }
}

/** Peak memory per repo and step name over tasks that ended in the last `days` days; steps without a measurement are skipped. */
export const memorySummary = async (db: Db, days: number): Promise<import("../data/build/index.ts").MemRow[]> => await loadMemorySummary(db, days);
