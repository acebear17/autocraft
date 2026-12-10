// Why a queued job or model call about an item does not start, for the item page, the agent's get_item and `workflow status`.
// Each reason is read from the rule that holds the work back, so it cannot disagree with what happens. A job: the pipeline switch,
// the claim's saved-state guard (src/data/jobs/queue.ts claimJob, not a rule of the start pass: a job whose saved_version is newer
// than what the job host reads, this build's SAVED_STATE_VERSION under job_host runner and the newest fresh claiming job worker's
// under workers), then the runner's start pass (runner.ts startJobs): task admission's in-flight limit (admission.ts), the same work or mutex
// (concurrency.ts jobBlockOf), the taker rule (concurrency.ts untakenTest) and the Task Runners' room (src/remote/room.ts jobRoom). A call: the model queue's whyWaiting
// (src/remote/queue-view.ts), the line the Work queue shows. Work none of them holds gets no reason. What only the runner process
// knows is not read: its job ceiling counts its own processes against a capacity it reads itself, and a Claude job still preparing
// its call holds a slot only inside it, so a job that waits only for those shows no reason. One reading of the runners and the
// model queue serves every question. A queued item task: for each Task Runner login its route considers, whether routing takes it
// now and why not (src/runner/core-route.ts runnerReasons), over the same view the item's facts read.
import { freshConfig, SETTINGS } from "../data/control/index.ts";
import { loadJobs, loadJobWorkers, loadLiveJobs, readableVersion } from "../data/jobs/index.ts";
import type { LiveJob } from "../data/jobs/types.ts";
import { loadQueue } from "../data/runners/index.ts";
import { orderedOf } from "../remote/cands.ts";
import { queueViewIn } from "../remote/queue-view.ts";
import { roomStateOf } from "../remote/room.ts";
import { loginWaitIn, runnerWaitText, waitingOnIn } from "../remote/takers.ts";
import { loadView } from "../remote/view.ts";
import { stageOfStep } from "../stages/registry.ts";
import { t } from "../i18n/index.ts";
import type { Db } from "../db/index.ts";
import type { Tier } from "../remote/protocol.ts";
import { AUTOPILOT_USER, KEY_ENABLED } from "./autopilot.ts";
import { jobBlockOf, STEP_PARALLEL_KEY, untakenTest, wantOf, type Active, type JobBlock } from "./concurrency.ts";
import { jobCalls } from "./runner.ts";
import { admission, admit, roomGated, stalledTaskJobs, startRooms, taskCounts } from "./admission.ts";
import { knownStep, loadSteps, modelsOf, usesClaude, type Params, type StepDef } from "./steps.ts";
import { SAVED_STATE_VERSION } from "./saved-state.ts";
import { aheadFor, runnerReasons, viewFor, type RunnerReason } from "./core-route.ts";
import { liveTasks, queuedRouteCands } from "../data/task/index.ts";
import { loadItemRow, loadItemRows } from "../data/item/index.ts";
import { loadQuiet } from "../data/security/index.ts";
import { itemId, type ItemKey, type ItemRow } from "../item/contract.ts";
import { HARNESS_KINDS, type Task, type TaskKind } from "../task/contract.ts";

/** One queued job or model call about an item: `title` its stage (or step) as the item page names it, `since` when it was queued; `why` one short line, or null when no rule holds it back. */
export type QueuedWork = { kind: "job" | "call"; id: number; step: string; title: string; since: string; why: string | null; /** A call's tier. */ tier?: Tier };

type Ref = { repo: string; number: number };
const keyOf = (r: Ref): string => `${r.repo}#${r.number}`;
const titleOf = (step: string): string => knownStep(step)?.title ?? step;
const workTitle = (step: string): string => stageOfStep(step)?.title ?? titleOf(step);

/**
 * Per item (`repo#n`), its queued jobs (a job whose `number` is the item: a lane job or a run for one item) and the queued calls that
 * name it, oldest first. `shown`: the reader may see whose Task Runner work waits for (operators and maintainers).
 */
export async function queuedOfItems(db: Db, refs: readonly Ref[], o: { shown: boolean; nowMs?: number }): Promise<Map<string, QueuedWork[]>> {
  const nowMs = o.nowMs ?? Date.now();
  const out = new Map<string, QueuedWork[]>(refs.map((r) => [keyOf(r), []]));
  if (!refs.length) return out;
  const [live, v, snapshot, cfg] = await db.together(() => Promise.all([loadLiveJobs(db), loadView(db, nowMs), loadQueue(db, nowMs), freshConfig(db, [KEY_ENABLED, STEP_PARALLEL_KEY, SETTINGS.taskAdmission.name, SETTINGS.taskAdmissionLimit.name, SETTINGS.jobHost.name])]));
  const queue = queueViewIn(v, snapshot, o.shown, { about: new Set(out.keys()) });
  for (const c of queue.calls) {
    for (const r of c.refs) out.get(keyOf(r))?.push({ kind: "call", id: c.id, step: c.step, title: workTitle(c.step), since: new Date(nowMs - c.waitedMs).toISOString(), why: c.why.text, tier: c.tier });
  }
  const jobs = live.filter((j) => j.state === "queued" && j.repo !== null && j.number !== null && j.step !== "security-fix" && out.has(`${j.repo}#${j.number}`));
  if (jobs.length) {
    const reads: Reads = { live, v, snapshot, cfg, shown: o.shown };
    const [rows, why] = await Promise.all([loadJobs(db, jobs.map((j) => j.id)), jobWaits(db, reads, jobs)]);
    for (const j of jobs) out.get(`${j.repo}#${j.number}`)!.push({ kind: "job", id: j.id, step: j.step, title: workTitle(j.step), since: rows.get(j.id)?.requested_at ?? new Date(nowMs).toISOString(), why: why.get(j.id) ?? null });
  }
  for (const list of out.values()) list.sort((a, b) => (a.since < b.since ? -1 : a.since > b.since ? 1 : a.id - b.id));
  return out;
}

/**
 * Per queued job of `ids`, why the runner's start pass passes it over now (jobWaits), for the job list and a job's page; absent when no
 * rule holds it back. `shown`: as queuedOfItems.
 */
export async function queuedJobWaits(db: Db, ids: readonly number[], o: { shown: boolean; nowMs?: number }): Promise<Map<number, string>> {
  if (!ids.length) return new Map();
  const nowMs = o.nowMs ?? Date.now();
  const [live, v, snapshot, cfg] = await db.together(() => Promise.all([loadLiveJobs(db), loadView(db, nowMs), loadQueue(db, nowMs), freshConfig(db, [KEY_ENABLED, STEP_PARALLEL_KEY, SETTINGS.taskAdmission.name, SETTINGS.taskAdmissionLimit.name, SETTINGS.jobHost.name])]));
  const want = new Set(ids), jobs = live.filter((j) => j.state === "queued" && want.has(j.id));
  return jobs.length ? await jobWaits(db, { live, v, snapshot, cfg, shown: o.shown }, jobs) : new Map();
}

type Reads = { live: readonly LiveJob[]; v: Awaited<ReturnType<typeof loadView>>; snapshot: Awaited<ReturnType<typeof loadQueue>>; cfg: Awaited<ReturnType<typeof freshConfig>>; shown: boolean };

/**
 * Per queued job of `jobs`, why it waits now; absent when nothing holds it back. The start pass's rules (startJobs) in its order, but
 * with the claim's saved-state guard (claimJob) checked ahead of them, after the pipeline switch: the start pass itself never checks
 * saved_version (under job_host workers it dispatches the job and only the worker's claim refuses it). The guard: a job whose
 * saved_version is newer than what the job host reads, this build's SAVED_STATE_VERSION under job_host runner, the newest fresh
 * claiming (not draining, not over its limit) job worker's under workers (none: no reason here; the health check's job-workers
 * warning covers that). The workers are read only when a job of `jobs` has a saved_version.
 */
async function jobWaits(db: Db, x: Reads, jobs: readonly LiveJob[]): Promise<Map<number, string>> {
  const { cfg, v, shown } = x;
  const [steps, hostReads] = await Promise.all([
    loadSteps(),
    cfg.jobHost !== "workers" ? SAVED_STATE_VERSION
      : jobs.some((j) => j.saved_version != null) ? loadJobWorkers(db).then((w) => readableVersion(w, v.now)) : null,
  ]);
  const running: Active[] = x.live.filter((j) => j.state === "running").map((j) => ({ id: j.id, step: j.step, state: j.state, repo: j.repo, number: j.number, params: j.params }));
  const untaken = await untakenTest(db, steps, v.now, v);
  let rooms: ReturnType<typeof startRooms> | undefined;
  // The in-flight limit alone: the job processes are the runner's own reading (see above), so they are never full here.
  const adm = admission(cfg.taskAdmission, cfg.taskAdmissionLimit, Infinity, Infinity, taskCounts(x.live, stalledTaskJobs(x.snapshot.calls, v.now)));
  const out = new Map<number, string>();
  for (const q of jobs) {
    const why = await (async (): Promise<string | null> => {
      if (cfg.pipelineDraining) return t("The pipeline is draining: no new job starts");
      if (q.requested_by === AUTOPILOT_USER && !cfg.pipelineEnabled) return t("The pipeline is off");
      // claimJob refuses such a job whatever the rules below say.
      if (q.saved_version != null && hostReads !== null && q.saved_version > hostReads) return t("Its saved state is version {saved}, newer than the job host reads ({reads}): it waits for a newer release", { saved: q.saved_version, reads: hostReads });
      if (admit(adm, 0, { task: q.step === "task", resumed: q.resumes > 0, serving: false }) === "wait") return t("{n} task runs are in flight, the most at once", { n: adm.limit ?? 0 });
      const step = steps.get(q.step);
      if (!step) return null;
      const block = await jobBlockOf(db, steps, { ...wantOf(q.step, q.params), repo: q.repo }, { states: ["running"], mutex: true, active: running, cap: cfg.stepParallel, untaken });
      if (block) return blockLine(block, q, shown);
      if (!claudeJob(step, q.params) || !q.repo) return null;
      const calls = jobCalls(q.step, q.repo, q.params);
      const none = await untaken({ step: q.step, repo: q.repo, params: q.params, ...(calls.refs && { refs: calls.refs }) });
      if (none) return none;
      if (!roomGated(adm, q.step === "task", q.resumes > 0)) return null;
      // With no job of its step running, a job starts without room (startJobs).
      if (!running.some((j) => j.step === step.name)) return null;
      rooms ??= startRooms(roomStateOf(v, orderedOf(x.snapshot, v.now)), adm);
      if (rooms.room(step.priority ?? 0, calls) > 0) return null;
      const call = { prompt_id: "", repos: calls.repos ?? [], step: q.step, ...(calls.refs && { refs: calls.refs }) };
      const [off] = waitingOnIn(v, call);
      if (off) return runnerWaitText(off, shown);
      const renew = loginWaitIn(v, call);
      if (renew) return runnerWaitText({ login: renew.login, renewsAt: renew.at }, shown);
      return t("Every Task Runner that may take it is busy");
    })();
    if (why !== null) out.set(q.id, why);
  }
  return out;
}

function claudeJob(step: StepDef, params: string): boolean {
  try { return usesClaude(modelsOf(step, JSON.parse(params) as Params)); } catch { return false; }
}

function blockLine(b: JobBlock, q: LiveJob, shown: boolean): string {
  if (b.kind === "parallel") return b.repos === 1 ? t("{step} is running on 1 repo, the most at once", { step: titleOf(q.step) }) : t("{step} is running on {n} repos, the most at once", { step: titleOf(q.step), n: b.repos });
  if (b.kind === "mutex") return t("Waiting for {step}, which does not run at the same time", { step: titleOf(b.job.step) });
  if (b.job.repo === q.repo && b.job.number === q.number) return t("Waiting for another job on this item");
  return shown && b.job.repo ? t("Waiting for another {step} job on {repo}", { step: titleOf(q.step), repo: b.job.repo }) : t("Waiting for another {step} job", { step: titleOf(q.step) });
}

// ---- why each Task Runner does or does not take an item's queued task -----------------------------------------------------------

/** A queued item task and each login's answer for it (runnerReasons); `since`: when its runner wait started, else when it was queued. */
export type TaskRunnerReasons = { taskId: number; kind: TaskKind; item: ItemKey; since: string; reasons: RunnerReason[] };

/** When a queued task has waited since: its item's runner wait for it, else its creation. */
const sinceOf = (task: Task, row: ItemRow): string =>
  row.wait?.kind === "runner" && (row.wait.detail.taskId === undefined || row.wait.detail.taskId === task.id) ? row.wait.since : task.createdAt;

/**
 * For each queued model task of the item, each login's answer (runnerReasons) over the view the item's facts read (aheadFor and
 * viewFor: the routing pass this process kept, else the runners' room). Empty, with no read of the runners, for an item with no
 * queued model task. The answers name logins: staff only.
 */
export async function taskRunnerReasons(db: Db, item: ItemKey, nowMs: number = Date.now()): Promise<TaskRunnerReasons[]> {
  const tasks = (await liveTasks(db, item)).filter((x) => x.state === "queued" && !HARNESS_KINDS.includes(x.kind));
  if (!tasks.length) return [];
  const id = itemId(item);
  const [row, quiet, ahead] = await Promise.all([loadItemRow(db, item), loadQuiet(db, [id]), aheadFor(db, nowMs)]);
  if (!row) return [];
  const v = viewFor(ahead, id, row);
  return tasks.map((task) => ({ taskId: task.id, kind: task.kind, item, since: sinceOf(task, row), reasons: runnerReasons(v, { task, row, quiet: quiet.size > 0 }) }));
}

/**
 * Every queued model task whose item waits for a Task Runner for it, with each login's answer, from one reading of the runners:
 * the self-evaluation's runner-wait detector reads it (src/eval/detect.ts).
 */
export async function runnerWaitsNow(db: Db, nowMs: number = Date.now()): Promise<TaskRunnerReasons[]> {
  const cands = (await queuedRouteCands(db)).filter(({ task, row }) => row.wait?.kind === "runner" && !HARNESS_KINDS.includes(task.kind));
  if (!cands.length) return [];
  const keys = [...new Map(cands.map(({ task }) => [itemId(task.item), task.item])).values()];
  const [rows, quiet, ahead] = await Promise.all([loadItemRows(db, keys), loadQuiet(db, keys.map(itemId)), aheadFor(db, nowMs)]);
  const out: TaskRunnerReasons[] = [];
  for (const { task } of cands) {
    const id = itemId(task.item), row = rows.get(id);
    if (row?.wait?.kind !== "runner" || (row.wait.detail.taskId !== undefined && row.wait.detail.taskId !== task.id)) continue;
    out.push({ taskId: task.id, kind: task.kind, item: task.item, since: row.wait.since, reasons: runnerReasons(viewFor(ahead, id, row), { task, row, quiet: quiet.has(id) }) });
  }
  return out;
}
