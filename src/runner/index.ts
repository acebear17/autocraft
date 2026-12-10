// autocraft-server runner serve | exec | worker | pool | enqueue | jobs | job | cancel | steps; autocraft-server pipeline on | off | status | limit
import { readSecrets } from "../dash/server/config.ts";
import { resumeStage, TripError } from "../data/control/index.ts";
import { DEFAULT_WORKER_LISTEN, startWorkerServer } from "../build/worker-api.ts";
import { startPodLauncher } from "../build/launcher.ts";
import { startAgentWorkspaces } from "../build/agent-workspaces.ts";
import { acquireLock } from "../mirror.ts";
import { audit } from "../dash/audit.ts";
import { scopeToTracked } from "../repos.ts";
import { execJob } from "./exec.ts";
import { exitCodeOf } from "./lifecycle.ts";
import { isDraining, isEnabled, LimitError, pipelineState, resetLimitCount, setEnabled, setLimit } from "./autopilot.ts";
import { enqueue, JobError, jobDb, listJobs, requestCancel, toJobs } from "./jobs.ts";
import type { Job } from "../../web/src/api/types.ts";
import { PICK_MINUTES_KEY, pickMinutes, setPickMinutes } from "../remote/picks.ts";
import { ParallelError, setStepParallel, stepParallelSetting } from "./concurrency.ts";
import { DEFAULT_MAX_JOBS, JOB_CAPACITY_MARK, Runner, runnerLockPath } from "./runner.ts";
import { capacityOf, capacityText } from "./capacity.ts";
import { scaleOf, scaleText, SCALE_MARK } from "./scale.ts";
import { idleText } from "../sched/idle.ts";
import { loadJobs, loadLaneState } from "../data/jobs/index.ts";
import { loadSteps } from "./steps.ts";
import { dbReady, startHealthServer } from "../health.ts";
import { envVar } from "../env.ts";
import { startDiscord } from "../discord/index.ts";
import { closeDb, dbTarget, openDb, setDbRole } from "../db/open.ts";
import { elect, LOST_LEADER_EXIT } from "../db/leader.ts";
import { startPathFlush } from "../db/path-meter.ts";
import { assertFence, FencedError, isFenced, setFence } from "../db/fence.ts";
import { inClusterApi } from "../build/kube-api.ts";
import { workerEndpointFromEnv, WorkerEndpointPublisher } from "../build/worker-endpoint.ts";
import { keepSnapshot } from "../itemtools/keeper.ts";
import { writeSync } from "node:fs";
import { watchStalls } from "./stalls.ts";
import { watchJobStalls } from "./job-run.ts";

const USAGE = `usage: autocraft-server runner serve
       autocraft-server runner pool [none|core|task|all|<step>,...]
       autocraft-server runner tool-host [job|pool]
       autocraft-server runner park [on|off]
       autocraft-server runner job-host [runner|workers]
       autocraft-server runner admission [jobs|inflight] [--limit N]
       autocraft-server runner sched [--tau-min N] [--strict on|off]
       autocraft-server runner steps
       autocraft-server runner enqueue <step> [--<param> <value> ...]
       autocraft-server runner jobs [--state queued|running|waiting|done|failed|cancelled] [--limit N]
       autocraft-server runner job <job id>
       autocraft-server runner cancel <job id>
       autocraft-server runner unpark`;

function die(msg: string): never {
  console.error(msg);
  process.exit(1);
}

async function serve(): Promise<void> {
  const lock = runnerLockPath();
  const release = acquireLock(lock);
  if (!release) die("another runner is running on this database");
  setDbRole("runner");
  const db = await openDb();
  await scopeToTracked(db);
  const ac = new AbortController();
  process.once("SIGTERM", () => ac.abort());
  process.once("SIGINT", () => ac.abort());
  // On a stop signal the runner claims nothing new and stops its jobs (10 s each to end, then killed). If that takes longer than the bound, exit anyway.
  const stopMs = (Number(envVar("STOP_TIMEOUT")) || 25) * 1000;
  // process.exit joins the worker threads, and a thread inside one long synchronous call cannot be terminated until the call returns: kill the process instead (the database is in WAL mode and survives it).
  const onStop = () => void setTimeout(() => (console.error("runner: stop timed out; exiting"), release(), process.kill(process.pid, "SIGKILL")), stopMs).unref();
  if (ac.signal.aborted) onStop();
  else ac.signal.addEventListener("abort", onStop, { once: true });

  // Of several copies on one Postgres database, one leads and the others wait (src/db/leader.ts). A standby answers the
  // probes on the worker API's address (/healthz 200, /readyz 503); in Kubernetes the worker API's EndpointSlice names
  // the leader alone.
  let leading = false;
  const state = () => (leading ? "leader" : "standby");
  const workerListen = envVar("WORKER_LISTEN") ?? DEFAULT_WORKER_LISTEN;
  let standbyProbes: Promise<{ close: () => Promise<void> } | null> | null = null;
  // Optional listener for the probes alone, for a runner whose worker API is not reachable by the prober.
  const healthListen = envVar("HEALTH_LISTEN");
  const health = healthListen
    ? await startHealthServer(healthListen, async () => leading && await dbReady(db), state).then(
        (h) => (console.log(`runner: health endpoints on ${h.url}`), h),
        (e: Error) => (console.error(`runner: health listener not started: ${e.message}`), null),
      )
    : null;
  // In Kubernetes the leader writes its address into the worker API's EndpointSlice (src/build/worker-endpoint.ts), once it
  // leads and again at every status beat while the slice names anything else.
  let endpoint: WorkerEndpointPublisher | null = null;
  const lease = await elect(db, "runner", {
    signal: ac.signal,
    onBeat: async () => await endpoint?.sync(),
    onStandby: () => {
      standbyProbes = startHealthServer(workerListen, async () => false, state).catch((e: Error) => (console.error(`runner: standby probes not started: ${e.message}`), null));
    },
  });
  // Kept answering through the startup work below, until the worker API takes the address over.
  const closeStandbyProbes = async () => await (await (standbyProbes as Promise<{ close: () => Promise<void> } | null> | null))?.close();
  if (!lease) {
    await closeStandbyProbes();
    await health?.close();
    release();
    await closeDb();
    console.log("runner: stopped while standby");
    return;
  }
  if (lease.epoch) setFence({ role: "runner", epoch: lease.epoch });
  leading = true;
  // The watchdog sends the diagnostic report's signal once per block only when Node was started to take it (--report-on-signal,
  // as the container's entrypoint does): without that, SIGUSR2 would end the process.
  const reportSignal = process.report.reportOnSignal ? process.report.signal as NodeJS.Signals : null;
  const stalls = watchStalls((l) => console.error(`runner: ${l}`), { watchdog: { prefix: "runner: ", reportSignal } });
  console.log(`runner: event loop watchdog on; ${reportSignal ? `a block over 5 s also writes a diagnostic report (${reportSignal})` : "no diagnostic report on a block (start Node with --report-on-signal for one)"}`);

  // The switch may take a while: the probes answer meanwhile. What fails here stops the runner, and the next start completes it.
  standbyProbes ??= startHealthServer(workerListen, async () => false, state).catch((e: Error) => (console.error(`runner: startup probes not started: ${e.message}`), null));
  stalls.step("the worker API start");
  // A single-process install (SQLite, or AUTOCRAFT_JOB_WORKER=inline) runs the job worker in this process, on the runner's database
  // handle, so job_host `workers` runs the same code as the worker pods; it claims only while job_host is `workers`.
  // The two share a holder id, so each leaves the other's jobs alone when it takes back expired leases, and the worker claims no
  // job the runner runs or has not yet recorded the end of.
  const worker = db.dialect === "sqlite" || envVar("JOB_WORKER") === "inline" ? await inlineJobWorker(db, (id) => runner.runs(id)) : null;
  const runner = new Runner({ db, lockFile: lock, maxJobs: Number(envVar("RUNNER_JOBS")) || DEFAULT_MAX_JOBS, ...(worker && { alsoMine: (id: number) => worker.host.mine(id) }) });
  // Fencing: a leader that lost its lease starts nothing more, kills its jobs and exits at once, so its container restarts
  // as a standby. Its writes already fail (src/db/fence.ts); the new leader resumes the jobs as after a crash. GitHub and
  // Kubernetes calls already in flight finish; the pod launcher checks the fence before each Kubernetes change.
  const fenced = () => {
    runner.abandon();
    // The in-process worker's jobs too: its isolated ones have process groups of their own, which this process's exit would leave running.
    void worker?.host.abandon();
    stalls.check();
    writeSync(2, `runner: lost the leader lease (${String((lease.lost.reason as Error | undefined)?.message ?? "")}); jobs killed, exiting\n`);
    process.exit(LOST_LEADER_EXIT);
  };
  if (lease.lost.aborted) fenced();
  lease.lost.addEventListener("abort", fenced, { once: true });
  console.log(`runner: started on ${(await loadSteps()).size} steps`);
  // The session key signs the dashboard's requests for the runner's files (build artifacts).
  let internalKey: string | null = null;
  try { internalKey = readSecrets(envVar("SECRETS_FILE")).sessionKey; } catch { /* logged at the first dashboard request, when a split install makes it matter */ }
  const fenceGuard = async () => {
    if (lease.lost.aborted) throw new FencedError("this process no longer leads the runner");
    await assertFence(db);
  };
  let ep: ReturnType<typeof workerEndpointFromEnv> = null;
  let api: ReturnType<typeof inClusterApi> = null;
  try {
    ep = workerEndpointFromEnv(workerListen);
    api = ep ? inClusterApi() : null;
    if (ep && !api) console.error("runner: AUTOCRAFT_WORKER_ENDPOINTSLICE is set outside a cluster; the worker API's EndpointSlice is not written");
  } catch (e) {
    console.error(`runner: the worker API's EndpointSlice is not written: ${(e as Error).message}`);
  }
  await closeStandbyProbes();
  const workers = await startWorkerServer({ db, internalKey, log: (l) => console.log(l) }).then(
    (w) => (console.log(`runner: worker API on ${w.url}`), w),
    (e: Error) => (console.error(`runner: worker API not started: ${e.message}`), null),
  );
  if (!workers && ep && api) {
    // A leader the EndpointSlice would name without a worker API serves no worker: it gives the lease up, so a standby
    // takes over, and exits for its supervisor to restart it.
    lease.lost.removeEventListener("abort", fenced);
    await lease.release();
    await health?.close();
    release();
    await closeDb();
    console.error("runner: takeover failed without the worker API; lease released, exiting");
    process.exit(1);
  }
  // Without an EndpointSlice a failure to listen (port in use) does not stop the pipeline; workers just cannot connect.
  if (workers && ep && api) {
    endpoint = new WorkerEndpointPublisher(db, api, ep, fenceGuard, (l) => console.log(l));
    void endpoint.sync().catch((e: unknown) => { if (!isFenced(e)) console.error(`runner: worker API EndpointSlice: ${(e as Error).message}`); });
  }
  stalls.step("the snapshot, pod launcher and Discord start");
  keepSnapshot(db, ac.signal, (l) => console.log(`runner: ${l}`));
  // Starts and follows the build pods of kubernetes environments; outside a cluster they report that they cannot.
  startPodLauncher(db, ac.signal, (l) => console.log(l), fenceGuard);
  // Runs the tool calls of workspaces agents opened through the MCP Connector (src/build/agent-workspaces.ts).
  startAgentWorkspaces(db, ac.signal, (l) => console.log(l), fenceGuard);
  // Optional: counts Discord mentions of tracked items when a bot token file is configured. A failure is logged and never stops the runner.
  try {
    await startDiscord(db, ac.signal, (l) => console.log(l));
  } catch (e) {
    console.error(`runner: Discord not started: ${(e as Error).message}`);
  }
  stalls.step("the pipeline");
  // The per-path minutes of this process (src/db/path-meter.ts), with those its jobs and the planner's thread hand over.
  const paths = startPathFlush(db, "runner");
  // The in-process worker starts once the runner's recover has run, so it claims nothing that recover still reads; its stop gives
  // its jobs back (park, or resume as after a stop) before the database closes.
  // Widened by hand: it is assigned in the serve callback, which TypeScript does not see, so it would narrow it to null.
  let workerDone = null as Promise<void> | null;
  const stopJobStalls = worker ? watchJobStalls(() => [...worker.host.running.keys()].map(String)) : null;
  try {
    await runner.serve(ac.signal, Number(envVar("RUNNER_POLL_MS")) || 2000, () => {
      if (worker) workerDone = worker.serve(ac.signal).catch((e: unknown) => console.error(`runner: job worker: ${(e as Error)?.stack ?? String(e)}`));
    });
  } finally {
    await workerDone;
    stopJobStalls?.();
    lease.lost.removeEventListener("abort", fenced);
    stalls.stop();
    await paths.stop();
    await health?.close();
    await workers?.close();
    await lease.release();
    release();
    await db.close();
  }
  console.log("runner: stopped");
}

/** The job worker of a single-process install (src/jobworker/main.ts), with each in-process job's output in its own log. */
async function inlineJobWorker(db: Awaited<ReturnType<typeof openDb>>, alsoMine: (id: number) => boolean): Promise<import("../jobworker/main.ts").JobWorker> {
  const [{ JobWorker }, { routeConsoleToJobs }, { logsDir }] = await Promise.all([import("../jobworker/main.ts"), import("./job-scope.ts"), import("./job-log.ts")]);
  routeConsoleToJobs();
  const worker = new JobWorker({ db, dbTarget: dbTarget(), logs: logsDir(), alsoMine });
  console.log(`runner: job worker in this process as ${worker.holder}, ${worker.room} jobs at once`);
  return worker;
}

async function exec(args: string[]): Promise<void> {
  const id = Number(args[0]);
  if (!Number.isInteger(id)) die(USAGE);
  setDbRole("job");
  // An error past the step (opening the database, storing the outcome) ends the process too; a broken connection resumes the job.
  process.exit(await execJob(id).catch((e: unknown) => { console.error((e as Error).stack ?? e); return exitCodeOf(e); }));
}

// One process of the runner's worker pool (src/runner/pool.ts); the runner starts it.
async function worker(args: string[]): Promise<void> {
  if (!/^\d+$/.test(args[0] ?? "")) die(USAGE);
  setDbRole("worker");
  const { workerMain } = await import("./worker-main.ts");
  await workerMain();
}

/** Shows or sets which steps run in the worker pool (setting runner_pool_steps); `none` runs every job in a process of its own. */
async function pool(args: string[]): Promise<void> {
  const [to, ...more] = args;
  if (more.length) die(USAGE);
  const [{ SETTINGS, readConfig, saveSettings }, { parsePoolSteps, poolStepsText, POOL_STEP_SETS }] = await Promise.all([import("../data/control/index.ts"), import("./pool-steps.ts")]);
  const db = await openDb();
  const key = SETTINGS.runnerPoolSteps.name;
  if (to !== undefined) {
    const known = await loadSteps();
    const words = to.split(",").map((w) => w.trim()).filter(Boolean);
    const bad = words.filter((w) => w !== "none" && w !== "all" && !POOL_STEP_SETS[w] && !known.has(w));
    if (!words.length || bad.length) die(`unknown: ${bad.join(", ") || to}; use none, ${Object.keys(POOL_STEP_SETS).join(", ")}, all or step names`);
    const value = poolStepsText(parsePoolSteps(to));
    await saveSettings(db, [{ key, value: value === "none" ? null : value }], "cli", { action: "runner-pool", target: key, details: { steps: value } });
  }
  console.log(`runner_pool_steps is ${(await readConfig(db, [key])).runnerPoolSteps}`);
}

/** Shows or sets who serves leased model calls' workspace tool calls (setting workspace_tool_host): the waiting job, or the pool's hosts. */
async function toolHost(args: string[]): Promise<void> {
  const [to, ...more] = args;
  if (more.length || (to !== undefined && to !== "job" && to !== "pool")) die(USAGE);
  const { SETTINGS, readConfig, saveSettings } = await import("../data/control/index.ts");
  const db = await openDb();
  const key = SETTINGS.workspaceToolHost.name;
  if (to === "job" && (await readConfig(db, [SETTINGS.jobHost.name])).jobHost === "workers") die("job_host is workers: job workers serve workspace tool calls only while the pool does; run `runner job-host runner` first");
  if (to === "job" && (await readConfig(db, [SETTINGS.runnerPark.name])).runnerPark) die("runner_park is on: jobs park only while the pool serves workspace tool calls; run `runner park off` and `runner unpark` first");
  if (to === "job") {
    const { loadScaleCounts } = await import("../data/jobs/index.ts");
    const parked = (await loadScaleCounts(db)).parkedJobs;
    if (parked > 0) die(`${parked} parked job${parked === 1 ? " waits" : "s wait"}: a job serving its own calls' tools cannot sleep through a lease; run \`runner park off\` and \`runner unpark\` first`);
  }
  if (to !== undefined) await saveSettings(db, [{ key, value: to === "job" ? null : to }], "cli", { action: "runner-tool-host", target: key, details: { host: to } });
  console.log(`workspace_tool_host is ${(await readConfig(db, [key])).workspaceToolHost}`);
}

/**
 * `runner job-host [runner|workers]`: the setting job_host, where jobs run: in the runner, or on the job workers it dispatches them to
 * (src/jobworker/main.ts). `workers` only while the pool's hosts serve workspace tool calls and jobs park (runner_park), since a
 * worker hosts tool calls as a pool worker does and a job waiting on a worker must not hold its room.
 */
async function jobHost(args: string[]): Promise<void> {
  const [to, ...more] = args;
  if (more.length || (to !== undefined && to !== "runner" && to !== "workers")) die(USAGE);
  const { SETTINGS, readConfig, saveSettings } = await import("../data/control/index.ts");
  const db = await openDb();
  const key = SETTINGS.jobHost.name;
  if (to === "workers") {
    const cfg = await readConfig(db, [SETTINGS.workspaceToolHost.name, SETTINGS.runnerPark.name]);
    if (cfg.workspaceToolHost !== "pool") die("workspace_tool_host is not pool: job workers serve workspace tool calls as the pool does; run `runner tool-host pool` first");
    if (!cfg.runnerPark) die("runner_park is off: a waiting job would hold a job worker's room; run `runner park on` first");
  }
  if (to !== undefined) await saveSettings(db, [{ key, value: to === "runner" ? null : to }], "cli", { action: "runner-job-host", target: key, details: { host: to } });
  console.log(`job_host is ${(await readConfig(db, [key])).jobHost}`);
}

/** `runner park [on|off]`: the setting runner_park (src/runner/park.ts), on only while workspace_tool_host is `pool`. */
async function park(args: string[]): Promise<void> {
  const [to, ...more] = args;
  if (more.length || (to !== undefined && to !== "on" && to !== "off")) die(USAGE);
  const { SETTINGS, readConfig, saveSettings } = await import("../data/control/index.ts");
  const db = await openDb();
  const key = SETTINGS.runnerPark.name;
  if (to === "off" && (await readConfig(db, [SETTINGS.jobHost.name])).jobHost === "workers") die("job_host is workers: a waiting job would hold a job worker's room; run `runner job-host runner` first");
  if (to === "on" && (await readConfig(db, [SETTINGS.workspaceToolHost.name])).workspaceToolHost !== "pool") die("workspace_tool_host is not pool: a job serving its own calls' tools cannot park; run `runner tool-host pool` first");
  if (to !== undefined) await saveSettings(db, [{ key, value: to === "on" ? "1" : null }], "cli", { action: "runner-park", target: key, details: { park: to } });
  console.log(`runner_park is ${(await readConfig(db, [key])).runnerPark ? "on" : "off"}${to === "off" ? "; `runner unpark` wakes the jobs parked now" : ""}`);
}

/**
 * `runner admission [jobs|inflight] [--limit N]`: the settings task_admission and task_admission_limit (src/runner/admission.ts).
 * Both take effect at the runner's next start pass; jobs already running are not touched.
 */
async function admissionCmd(args: string[]): Promise<void> {
  const at = args.indexOf("--limit");
  const n = at < 0 ? undefined : args[at + 1];
  const rest = at < 0 ? args : args.filter((_, i) => i !== at && i !== at + 1);
  const [to, ...more] = rest;
  if (more.length || (to !== undefined && to !== "jobs" && to !== "inflight") || (at >= 0 && !(/^\d+$/.test(n ?? "") && Number(n) >= 1 && Number(n) <= 100_000))) die(USAGE);
  const { SETTINGS, readConfig, saveSettings } = await import("../data/control/index.ts");
  const db = await openDb();
  const mode = SETTINGS.taskAdmission.name, limit = SETTINGS.taskAdmissionLimit.name;
  const rows = [...(to !== undefined ? [{ key: mode, value: to === "jobs" ? null : to }] : []), ...(n !== undefined ? [{ key: limit, value: n }] : [])];
  if (rows.length) await saveSettings(db, rows, "cli", { action: "runner-admission", target: mode, details: { mode: to ?? null, limit: n === undefined ? null : Number(n) } });
  const cfg = await readConfig(db, [mode, limit, SETTINGS.runnerPark.name]);
  console.log(`task_admission is ${cfg.taskAdmission}, task_admission_limit ${cfg.taskAdmissionLimit}${cfg.taskAdmission === "inflight" ? ` (task runs in flight)` : " (applies under inflight)"}`);
  if (cfg.taskAdmission === "inflight" && !cfg.runnerPark) console.log("runner_park is off: a waiting task run keeps its process, so the job ceiling, not the in-flight limit, bounds task runs");
}

/**
 * `runner sched [--tau-min N] [--strict on|off]`: the scheduler score's settings sched_tau_minutes and sched_strict_people_first
 * (src/sched/score.ts). Both take effect at the next scheduler pass and routing pass.
 */
async function schedCmd(args: string[]): Promise<void> {
  const opt = (name: string): string | undefined => { const i = args.indexOf(name); return i < 0 ? undefined : args[i + 1] ?? ""; };
  const tau = opt("--tau-min"), strict = opt("--strict");
  const known = args.every((a, i) => ["--tau-min", "--strict"].includes(a) || ["--tau-min", "--strict"].includes(args[i - 1] ?? ""));
  if (!known || (tau !== undefined && !(/^\d+$/.test(tau) && Number(tau) >= 1 && Number(tau) <= 1440)) || (strict !== undefined && strict !== "on" && strict !== "off")) die(USAGE);
  const { SETTINGS, readConfig, saveSettings } = await import("../data/control/index.ts");
  const db = await openDb();
  const tauKey = SETTINGS.schedTauMinutes.name, strictKey = SETTINGS.schedStrictPeopleFirst.name;
  const rows = [...(tau !== undefined ? [{ key: tauKey, value: tau }] : []), ...(strict !== undefined ? [{ key: strictKey, value: strict === "on" ? null : "off" }] : [])];
  if (rows.length) await saveSettings(db, rows, "cli", { action: "runner-sched", target: tauKey, details: { tauMinutes: tau === undefined ? null : Number(tau), strict: strict ?? null } });
  const cfg = await readConfig(db, [tauKey, strictKey]);
  console.log(`sched_tau_minutes is ${cfg.schedTauMinutes}, sched_strict_people_first ${cfg.schedStrictPeopleFirst ? "on (people's work first in each band)" : "off (weight and waiting time order people's and automatic work together)"}`);
}

async function steps(): Promise<void> {
  for (const s of (await loadSteps()).values()) {
    const why = s.available?.();
    console.log(`${s.name.padEnd(16)} ${s.title}${why ? ` (${why})` : ""}`);
    for (const p of s.params) console.log(`  --${p.name.padEnd(12)} ${p.kind}${p.kind === "enum" ? ` ${p.options.join("|")}` : p.kind === "int" ? ` ${p.min}..${p.max}` : ""}${p.required ? " (required)" : ""}`);
  }
}

// Recorded as `cli`: only someone with a shell on the host can run this.
async function enqueueCmd(args: string[]): Promise<void> {
  const [name, ...rest] = args;
  if (!name) die(USAGE);
  const step = (await loadSteps()).get(name) ?? die(`no step ${name}`);
  const params: Record<string, string | number> = {};
  for (let i = 0; i < rest.length; i += 2) {
    const k = rest[i]?.replace(/^--/, "") ?? "";
    const p = step.params.find((x) => x.name === k);
    if (!p || rest[i + 1] === undefined) die(`unknown or incomplete option ${rest[i]}`);
    params[k] = p.kind === "int" ? Number(rest[i + 1]) : rest[i + 1]!;
  }
  const db = await openDb();
  await scopeToTracked(db);
  try {
    const job = await enqueue(db, name, params, "cli");
    console.log(`job ${job.id} queued: ${job.step} ${JSON.stringify(job.params)}`);
  } catch (e) {
    if (e instanceof JobError) die(e.message);
    throw e;
  }
}

/** `runner jobs`: the latest jobs, each running one with the process that holds it (the runner, or a job worker). */
async function jobs(args: string[]): Promise<void> {
  const state = args[args.indexOf("--state") + 1];
  const limit = Number(args[args.indexOf("--limit") + 1]) || 20;
  const db = await openDb();
  const list = await listJobs(db, { state: args.includes("--state") ? (state as never) : undefined, limit });
  const held = await loadJobs(db, list.jobs.filter((j) => j.state === "running").map((j) => j.id));
  for (const j of list.jobs) console.log(jobLine(j, held.get(j.id)?.held_by));
}

/** A job's line in `runner jobs`; a running one with the process that holds it. */
const jobLine = (j: Job, holder: string | null | undefined): string => {
  const by = j.state === "running" ? ` [${holder ?? "no holder"}]` : "";
  return `${String(j.id).padStart(5)} ${j.state.padEnd(9)} ${j.step.padEnd(16)} ${j.requestedAt.slice(0, 16)} ${j.requestedBy.padEnd(12)}${by} ${j.summary ?? j.error ?? j.progress ?? ""}`;
};

/** `runner job <id>`: the job's line as `runner jobs` shows it, then what it cost the database, by call site. */
async function jobCmd(args: string[]): Promise<void> {
  const id = Number(args[0]);
  if (!Number.isInteger(id) || id < 1 || args.length !== 1) die(USAGE);
  const db = await openDb();
  const row = (await loadJobs(db, [id])).get(id) ?? die(`no job ${id}`);
  const [j] = await toJobs(db, [row]);
  console.log(jobLine(j!, row.held_by));
  const d = jobDb(row);
  console.log(`database: ${d.statements} statements, ${d.roundTrips} round trips, ${d.ms} ms`);
  if (!d.sites.length) {
    console.log("no statements by call site recorded");
    return;
  }
  console.log(`${"statements".padStart(10)} ${"trips".padStart(7)} ${"rows".padStart(8)} ${"ms".padStart(8)}  site`);
  for (const s of d.sites) console.log(`${String(s.statements).padStart(10)} ${String(s.roundTrips).padStart(7)} ${String(s.rows).padStart(8)} ${String(s.ms).padStart(8)}  ${s.site}`);
}

async function cancel(args: string[]): Promise<void> {
  const id = Number(args[0]);
  if (!Number.isInteger(id)) die(USAGE);
  try {
    const j = await requestCancel(await openDb(), id, "cli");
    console.log(`job ${id}: ${j.state === "cancelled" ? "cancelled" : "cancel requested"}`);
  } catch (e) {
    if (e instanceof JobError) die(e.message);
    throw e;
  }
}

/** Wakes every parked job now: the rollback of the setting `runner_park` (src/runner/park.ts), after it is turned off. */
async function unpark(args: string[]): Promise<void> {
  if (args.length) die(USAGE);
  const { unparkAll } = await import("./park.ts");
  const ids = await unparkAll(await openDb());
  console.log(ids.length ? `woke ${ids.length} parked job${ids.length === 1 ? "" : "s"}: ${ids.join(", ")}` : "no parked jobs");
}

const SUB: Record<string, (args: string[]) => Promise<void> | void> = { serve, exec, worker, pool, "tool-host": toolHost, park, "job-host": jobHost, admission: admissionCmd, sched: schedCmd, steps, enqueue: enqueueCmd, jobs, job: jobCmd, cancel, unpark };

export const commands = {
  pipeline: { summary: "pipeline switch and limits: on | off | drain | status | limit <step> --per-day N | resume <stage>[:<repo>]", run: (args: string[]) => pipeline(args) },
  runner: {
    summary: "pipeline runner: serve | pool | tool-host | park | job-host | admission | sched | steps | enqueue | jobs | job | cancel | unpark",
    run: async (args: string[]) => {
      const f = args[0] ? SUB[args[0]] : undefined;
      if (!f) die(USAGE);
      await f(args.slice(1));
    },
  },
};

const PIPELINE_USAGE = `usage: autocraft-server pipeline on [--if-draining] | off | drain | status
       autocraft-server pipeline limit <step> --per-day <N|none>
       autocraft-server pipeline limit reset <step>|--all
       autocraft-server pipeline parallel [<N|none>]
       autocraft-server pipeline pick-minutes [<minutes>]
       autocraft-server pipeline resume <stage>[:<repo>] | outside-surge`;

// Recorded as `cli`: only someone with a shell on the host can run this.
async function pipeline(args: string[]): Promise<void> {
  const [sub, ...rest] = args;
  const db = await openDb();
  const mode = await isEnabled(db) ? "on" : await isDraining(db) ? "drain" : "off";
  if ((sub === "drain" && mode === "off") || (sub === "on" && rest[0] === "--if-draining" && mode !== "drain")) {
    // A deploy drains from On only and ends only a drain it started: an operator's Off stays Off.
    if (sub === "drain") die(`pipeline is OFF; not draining`);
    console.log(`pipeline is ${mode === "on" ? "ON" : "OFF"}; left as it is`);
    return;
  }
  if (sub === "on" || sub === "off" || sub === "drain") {
    await setEnabled(db, sub === "on", "cli", sub === "drain" ? "drain" : "off");
    await audit(db, "cli", "pipeline-switch", "pipeline", { enabled: sub === "on", ...(sub === "drain" && { draining: true }) });
    console.log(`pipeline ${sub}`);
  } else if (sub === "parallel") {
    if (rest.length > 1) die(PIPELINE_USAGE);
    try {
      if (rest[0] !== undefined) await setStepParallel(db, rest[0], "cli");
    } catch (e) {
      if (e instanceof ParallelError) die(e.message);
      throw e;
    }
    console.log(`step_parallel ${await stepParallelSetting(db)}`);
    return;
  } else if (sub === "pick-minutes") {
    if (rest.length > 1) die(PIPELINE_USAGE);
    try {
      if (rest[0] !== undefined) await setPickMinutes(db, rest[0], "cli");
    } catch (e) {
      die((e as Error).message);
    }
    console.log(`${PICK_MINUTES_KEY} ${await pickMinutes(db)}`);
    return;
  } else if (sub === "resume") {
    if (rest.length !== 1) die(PIPELINE_USAGE);
    try {
      await resumeStage(db, rest[0]!, "cli");
      console.log(`${rest[0]} resumed`);
    } catch (e) {
      if (e instanceof TripError) die(e.message);
      throw e;
    }
  } else if (sub === "limit" && rest[0] === "reset") {
    const target = rest[1] === "--all" ? "all" : rest[1];
    if (!target || rest.length > 2) die(PIPELINE_USAGE);
    try {
      const { steps } = await resetLimitCount(db, target, "cli");
      console.log(`reset today's count of ${steps.length === 1 ? steps[0] : `${steps.length} stages`}`);
    } catch (e) {
      if (e instanceof LimitError) die(e.message);
      throw e;
    }
  } else if (sub === "limit") {
    const step = rest[0], n = rest[rest.indexOf("--per-day") + 1];
    if (!step || rest.indexOf("--per-day") < 0 || n === undefined) die(PIPELINE_USAGE);
    try {
      await setLimit(db, step, { perDay: n === "none" ? null : Number(n) }, "cli");
    } catch (e) {
      if (e instanceof LimitError) die(e.message);
      throw e;
    }
  } else if (sub !== "status") die(PIPELINE_USAGE);
  const s = await pipelineState(db);
  console.log(`pipeline ${s.enabled ? "ON" : s.draining ? "DRAINING" : "OFF"}${s.changedAt ? ` (set by ${s.changedBy} at ${s.changedAt.slice(0, 16)})` : ""}`);
  const marks = await loadLaneState(db, ["mark"]);
  const cap = capacityOf(marks.get(`mark|${JOB_CAPACITY_MARK}|`)?.value);
  if (cap) console.log(capacityText(cap));
  const scale = scaleOf(marks.get(`mark|${SCALE_MARK}|`)?.value);
  if (scale) console.log(`scale at ${scale.at.slice(11, 19)}: ${scaleText(scale)}`);
  if (scale?.idle) console.log(`capacity at ${scale.at.slice(11, 19)}: ${idleText(scale.idle)}`);
  for (const l of s.limits) {
    console.log(`${l.step.padEnd(14)} ${String(l.usedToday).padStart(5)} / ${l.perDay === null ? "no limit" : l.perDay}${l.pausedReason ? `  ${l.pausedReason}` : ""}`);
  }
}
