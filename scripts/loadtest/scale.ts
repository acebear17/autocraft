// The scale load test (docs/operations.md, "Scale load test"): the real dashboards, runner leader and standby and periodic
// process on a throwaway Postgres, real Task Runners whose harness is scripts/loadtest/fake-harness.mjs, a fake cluster
// (scripts/loadtest/cluster.mjs behind AUTOCRAFT_KUBE_FAKE), a fake `gh` (scripts/loadtest/fake-gh.mjs) and a git daemon
// serving local repositories in place of GitHub. A maintainer asks for a review on every seeded PR at once; the test samples
// the writer lock, the connections, the task runs and the `scale` mark while faults run, then prints a summary and exits 1
// when a fail condition holds. No model call and no GitHub request is made.
//
//   pnpm loadtest:scale [--smoke] [--dir D] [--tasks N] [--repos N] [--runners N] [--slots N] [--runner-jobs N]
//                       [--time-scale S] [--max-minutes M] [--no-faults] [--domains LIST] [--write-mode lock|serializable] [--pool STEPS] [--tool-host job|pool] [--park] [--admission jobs|inflight] [--admission-limit N] [--db-latency-ms N]
//                       [--tools-per-min N] [--tool-ms MIN-MAX] [--profile] [--job-workers N]
//
// --domains seeds the setting `writer_lock_domains` (a comma list of classes, src/db/domains.ts) before the processes start.
// --write-mode seeds `pg_write_mode` (src/db/write-mode.ts): `serializable` runs writes SERIALIZABLE, run again on a conflict.
// --pool seeds `runner_pool_steps` (none, core, task, all or step names, src/runner/pool-steps.ts): those steps' jobs run in the worker pool.
// --tool-host seeds `workspace_tool_host` (src/build/workspace-host.ts): `pool` serves workspace tool calls from the serve lease holders.
// --park seeds `runner_park` on (src/runner/park.ts; needs --tool-host pool): task runs that only wait park their jobs.
// --admission and --admission-limit seed `task_admission` and `task_admission_limit` (src/runner/admission.ts).
// --tools-per-min: workspace tool calls (shell, read, grep, edit) each model session makes per minute of real time (default 6;
// production's sessions made about 5); --tool-ms: how long a shell command runs in the pod, real ms (default 500-5000).
// --profile: the runners run with --cpu-prof (profiles in <dir>/profiles, written when a runner stops: the rolling restarts and the end).
// --job-workers N: seeds `job_host` workers (src/jobworker/main.ts) and starts N `jobworker serve` processes; it turns on --tool-host
// pool and --park, which `runner job-host workers` needs. Its faults: the rolling runner restart, the runner leader SIGKILL, one job
// worker SIGKILL and one rolling SIGTERM restart of the job workers; it adds the checks that both worker faults ran to the end and
// every worker is alive after them, that no model call, workspace tool call or task run failed, that no job failed as a stopped
// runner or with an infra error, that a job whose lease a worker fault took is claimed again within JOB_HOLD_MS, a worker poll,
// a worker pass and the watcher's 500 ms reading interval, that a stopping worker gives its jobs back, and that no task run
// changed jobs.
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { createWriteStream, mkdirSync, readdirSync, readFileSync, writeFileSync, chmodSync, existsSync, symlinkSync } from "node:fs";
import { createServer } from "node:http";
import { homedir, hostname } from "node:os";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { startCluster } from "./cluster.mjs";
import { freePort, pct, sleep } from "./rig.mjs";

const ROOT = resolve(import.meta.dirname, "../..");
const HERE = import.meta.dirname;
const { values: a } = parseArgs({
  options: {
    smoke: { type: "boolean", default: false }, dir: { type: "string" },
    tasks: { type: "string" }, repos: { type: "string" }, runners: { type: "string" }, slots: { type: "string" },
    "runner-jobs": { type: "string" }, "time-scale": { type: "string" }, "max-minutes": { type: "string" }, "no-faults": { type: "boolean", default: false },
    domains: { type: "string" }, "write-mode": { type: "string" }, pool: { type: "string" }, "tool-host": { type: "string" }, park: { type: "boolean", default: false },
    admission: { type: "string" }, "admission-limit": { type: "string" },
    "db-latency-ms": { type: "string" }, "tools-per-min": { type: "string" }, "tool-ms": { type: "string" }, profile: { type: "boolean", default: false },
    "job-workers": { type: "string" },
  },
});
const smoke = a.smoke;
/** Job worker processes (--job-workers); 0 runs the jobs in the runner, as without the option. */
const jobWorkers = a["job-workers"] === undefined ? 0 : Number(a["job-workers"]);
if (!Number.isInteger(jobWorkers) || (a["job-workers"] !== undefined && jobWorkers < 1)) throw new Error("--job-workers is a whole number of at least 1");
if (jobWorkers > 0 && a["tool-host"] === "job") throw new Error("--job-workers needs --tool-host pool: job workers serve workspace tool calls as the pool does");
const cfg = {
  tasks: Number(a.tasks ?? (smoke ? 30 : 400)),
  repos: Number(a.repos ?? (smoke ? 8 : 40)),
  runners: Number(a.runners ?? (smoke ? 5 : 25)),
  slots: Number(a.slots ?? 4),
  scale: Number(a["time-scale"] ?? 0.1),
  maxMinutes: Number(a["max-minutes"] ?? (smoke ? 4 : 18)),
  runnerJobs: a["runner-jobs"],
  faults: !a["no-faults"],
  domains: a.domains ?? null,
  writeMode: a["write-mode"] ?? null,
  pool: a.pool ?? null,
  // Job workers need the pool's tool host and parking (`runner job-host workers` refuses them otherwise): the option turns both on.
  toolHost: a["tool-host"] ?? (jobWorkers > 0 ? "pool" : null),
  park: a.park || jobWorkers > 0,
  jobWorkers,
  admission: a.admission ?? null,
  admissionLimit: a["admission-limit"] ?? null,
  /** Round-trip time added to every database request of the processes the test starts (production's p50 is 23 ms). */
  dbLatencyMs: Number(a["db-latency-ms"] ?? 23),
  toolsPerMin: Number(a["tools-per-min"] ?? 6),
  toolMs: (a["tool-ms"] ?? "500-5000").split("-").map(Number) as [number, number],
};
if (!Number.isFinite(cfg.dbLatencyMs) || cfg.dbLatencyMs < 0) throw new Error("--db-latency-ms is a number of milliseconds, 0 or more");
if (!(cfg.toolsPerMin >= 0) || cfg.toolMs.length !== 2 || !cfg.toolMs.every((v) => v >= 0)) throw new Error("--tools-per-min is a number, --tool-ms MIN-MAX in ms");
if (cfg.toolHost !== null && cfg.toolHost !== "job" && cfg.toolHost !== "pool") throw new Error("--tool-host is job or pool");
if (cfg.admission !== null && cfg.admission !== "jobs" && cfg.admission !== "inflight") throw new Error("--admission is jobs or inflight");
if (cfg.park && cfg.toolHost !== "pool") throw new Error("--park needs --tool-host pool: jobs park only while the pool serves workspace tool calls");
const S = cfg.scale;
/** Real ms of a production-time duration. */
const sc = (ms: number) => Math.max(1, Math.round(ms * S));
const CALL_MS: [number, number] = [sc(2 * 60_000), sc(10 * 60_000)];
const POD_START_MS = sc(7 * 60_000);
const MAX_CONNECTIONS = 200;
/** The connection budget of section 5 after the pool: W workers × (pool P + 1 listen) above the fixed processes. */
const W = 8, P = 8;

const stamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
const dir = resolve(a.dir ?? join(homedir(), ".cache/scale-loadtest", `${smoke ? "smoke" : "full"}-${stamp}`));
const mk = (d: string) => (mkdirSync(d, { recursive: true, mode: 0o700 }), d);
mk(dir);
const logs = mk(join(dir, "logs"));
const t0 = Date.now();
const note = (l: string) => console.log(`[${String(Math.round((Date.now() - t0) / 1000)).padStart(4)} s] ${l}`);

// ---- Postgres -----------------------------------------------------------------------------------------------------------

process.env.DOCKER_HOST ??= `unix:///run/user/${process.getuid?.()}/docker.sock`;
const pgOut = execFileSync(join(ROOT, "scripts/pg-test.sh"), ["start", ...(cfg.dbLatencyMs > 0 ? ["--tcp"] : [])], { encoding: "utf8", env: { ...process.env, AUTOCRAFT_TEST_PG_MAX_CONNECTIONS: String(MAX_CONNECTIONS) } }).trim();
const container = pgOut.split(" ")[0]!;
/** The test's own connection (seeding, sampling): direct, so its samples are not delayed. */
const DB_URL = pgOut.slice(container.length + 1);
/** What every process the test starts connects to: the latency proxy's address when a latency is set, else DB_URL. */
let PROC_DB_URL = DB_URL;
let latencyProxy: ChildProcess | null = null;
if (cfg.dbLatencyMs > 0) {
  // The proxy delays each direction, so half the round trip each way. It runs in its own process so the test's event loop does not add delay.
  const target = DB_URL.slice(DB_URL.indexOf("@") + 1).split("/")[0]!;
  latencyProxy = spawn(process.execPath, ["--no-warnings", join(ROOT, "scripts/latency-proxy.ts"), target, "--delay", String(cfg.dbLatencyMs / 2)], { detached: true, stdio: ["ignore", "pipe", "inherit"] });
  const address = await new Promise<string>((resolve, reject) => {
    latencyProxy!.once("error", reject);
    latencyProxy!.once("exit", () => reject(new Error("the latency proxy exited before it listened")));
    latencyProxy!.stdout!.once("data", (d: Buffer) => resolve(String(d).trim()));
  });
  PROC_DB_URL = `${DB_URL.slice(0, DB_URL.indexOf("@") + 1)}${address}${DB_URL.slice(DB_URL.indexOf("@") + 1 + target.length)}`;
}
const procs = new Map<string, { p: ChildProcess; name: string }>();
/** Set when the test stops its processes (the end of the run, or cleanup): a runner or periodic process that exits then is not started again. */
let rigStopping = false;
/** Respawns waiting out their delay: cleared when the test stops, so none starts after. */
const respawnTimers = new Set<NodeJS.Timeout>();
const stopRespawns = () => {
  rigStopping = true;
  for (const t of respawnTimers) clearTimeout(t);
  respawnTimers.clear();
};
let cleaned = false;
async function cleanup(): Promise<void> {
  if (cleaned) return;
  cleaned = true;
  stopRespawns();
  for (const { p } of procs.values()) { try { process.kill(-p.pid!, "SIGKILL"); } catch { /* gone */ } }
  if (latencyProxy?.pid) { try { process.kill(-latencyProxy.pid, "SIGKILL"); } catch { /* gone */ } }
  try { execFileSync(join(ROOT, "scripts/pg-test.sh"), ["stop", container], { stdio: "ignore" }); } catch { /* best effort */ }
}
process.once("SIGINT", () => void cleanup().then(() => process.exit(130)));
process.once("SIGTERM", () => void cleanup().then(() => process.exit(143)));

let exitCode = 1;
try {
  exitCode = await main();
} catch (e) {
  console.error(`loadtest: ${(e as Error).stack ?? e}`);
} finally {
  await cleanup();
}
process.exit(exitCode);

async function main(): Promise<number> {
  note(`Postgres ${container.slice(0, 12)} (max_connections ${MAX_CONNECTIONS}); work dir ${dir}`);
  note(`${cfg.tasks} review tasks over ${cfg.repos} repos; ${cfg.runners} Task Runners x ${cfg.slots} slots; time scale ${S} (calls ${CALL_MS[0] / 1000}-${CALL_MS[1] / 1000} s, pod start ${POD_START_MS / 1000} s)`);
  process.env.AUTOCRAFT_REMOTE_TIME_SCALE = String(S);
  const { connectDb } = await import("../../src/db/open.ts");
  const { queryDb } = await import("../../src/db/query-db.ts");
  const db = await connectDb(DB_URL, { role: "cli", migrate: true });
  const q = queryDb(db);
  const raw = async <T = Record<string, unknown>>(sql: string): Promise<T[]> => (await q.prepare(sql).all()) as T[];

  // ---- the stand-ins for GitHub: git repositories, a git daemon, a fake gh ---------------------------------------------
  const OWNER = "loadtest";
  const home = mk(join(dir, "home"));
  const fixups = mk(join(dir, "fixups"));
  const repos = Array.from({ length: cfg.repos }, (_, i) => `ltrepo${String(i + 1).padStart(2, "0")}`);
  const ghState: { owner: string; repos: Record<string, { main: string; prs: Record<number, string> }> } = { owner: OWNER, repos: {} };
  const perRepo = Math.ceil(cfg.tasks / cfg.repos);
  const items: { repo: string; number: number }[] = [];
  const gitEnv = { GIT_AUTHOR_NAME: "load test", GIT_AUTHOR_EMAIL: "lt@localhost", GIT_COMMITTER_NAME: "load test", GIT_COMMITTER_EMAIL: "lt@localhost", GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" };
  const git = (gd: string, args: string[], input?: string) => execFileSync("git", args, { env: { ...process.env, ...gitEnv, GIT_DIR: gd }, input, encoding: "utf8" }).trim();
  for (const [ri, repo] of repos.entries()) {
    const gd = join(fixups, repo);
    execFileSync("git", ["init", "--bare", "--quiet", gd], { env: { ...process.env, ...gitEnv } });
    git(gd, ["config", "uploadpack.allowAnySHA1InWant", "true"]);
    const blob = (text: string) => git(gd, ["hash-object", "-w", "--stdin"], text);
    const tree = (files: Record<string, string>) => git(gd, ["mktree"], Object.entries(files).map(([n, b]) => `100644 blob ${b}\t${n}`).join("\n") + "\n");
    const readme = blob(`# ${repo}\n`);
    const src = (n: number) => git(gd, ["mktree"], `100644 blob ${blob(`change ${n}\n`)}\tchange.txt\n`);
    const baseTree = tree({ "README.md": readme });
    const main = git(gd, ["commit-tree", baseTree, "-m", "base"]);
    git(gd, ["update-ref", "refs/heads/main", main]);
    git(gd, ["symbolic-ref", "HEAD", "refs/heads/main"]);
    ghState.repos[repo] = { main, prs: {} };
    for (let n = 1; n <= perRepo && items.length < cfg.tasks; n++) {
      const t = git(gd, ["mktree"], `100644 blob ${readme}\tREADME.md\n040000 tree ${src(n)}\tsrc\n`);
      const head = git(gd, ["commit-tree", t, "-p", main, "-m", `change ${n}`]);
      git(gd, ["update-ref", `refs/pull/${n}/head`, head]);
      git(gd, ["update-ref", `refs/heads/change-${n}`, head]);
      ghState.repos[repo]!.prs[n] = head;
      items.push({ repo, number: n });
    }
    if (ri === 0) note(`git: ${repos.length} repositories, ${perRepo} PRs each`);
  }
  const ghStatePath = join(dir, "github.json");
  writeFileSync(ghStatePath, JSON.stringify(ghState));
  const bin = mk(join(dir, "bin"));
  if (!existsSync(join(bin, "gh"))) symlinkSync(join(HERE, "fake-gh.mjs"), join(bin, "gh"));
  chmodSync(join(HERE, "fake-gh.mjs"), 0o755);
  const gitPort = await freePort();
  const daemon = spawn("git", ["daemon", "--reuseaddr", "--export-all", `--base-path=${fixups}`, "--listen=127.0.0.1", `--port=${gitPort}`, "--enable=upload-pack", fixups], { detached: true, stdio: ["ignore", "ignore", "pipe"] });
  procs.set("git-daemon", { p: daemon, name: "git-daemon" });
  daemon.stderr!.pipe(createWriteStream(join(logs, "git-daemon.log")));

  // ---- fake cluster and ledger -------------------------------------------------------------------------------------------
  const cluster = await startCluster({ startMs: POD_START_MS, toolMs: () => cfg.toolMs[0] + Math.random() * (cfg.toolMs[1] - cfg.toolMs[0]) });
  const ledger = { started: 0, answered: 0, tools: 0, toolErrors: 0, toolErrorKinds: new Map<string, number>() };
  const ledgerServer = createServer((req, res) => void (async () => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    try {
      const m = JSON.parse(Buffer.concat(chunks).toString()) as { ev: string };
      if (m.ev === "start") ledger.started++;
      else if (m.ev === "answered") ledger.answered++;
      else if (m.ev.startsWith("tools ")) { const [, n, e] = m.ev.split(" "); ledger.tools += Number(n); ledger.toolErrors += Number(e); }
      else if (m.ev.startsWith("toolerr ")) { const k = m.ev.slice(8, 90).replace(/\d+/g, "N"); ledger.toolErrorKinds.set(k, (ledger.toolErrorKinds.get(k) ?? 0) + 1); }
    } catch { /* ignore */ }
    res.writeHead(200).end("ok");
  })());
  const ledgerPort = await freePort();
  await new Promise<void>((r) => ledgerServer.listen(ledgerPort, "127.0.0.1", r));

  // ---- seed ----------------------------------------------------------------------------------------------------------------
  const { saveSettings } = await import("../../src/data/control/settings.ts");
  const { reloadRepoOwners } = await import("../../src/repos.ts");
  const { emit } = await import("../../src/item/events.ts");
  const { createToken } = await import("../../src/dash/mcp/tokens.ts");
  const { saveUserSettings } = await import("../../src/data/runners/user-settings.ts");
  const { saveRunnerMaxCalls } = await import("../../src/data/runners/helpers.ts");
  const now = () => new Date().toISOString();
  await saveSettings(db, [{ key: "core_v2", value: "1" }, { key: "github_identity", value: "box" }, ...(cfg.domains ? [{ key: "writer_lock_domains", value: cfg.domains }] : []), ...(cfg.writeMode ? [{ key: "pg_write_mode", value: cfg.writeMode }] : []), ...(cfg.pool ? [{ key: "runner_pool_steps", value: cfg.pool }] : []), ...(cfg.toolHost ? [{ key: "workspace_tool_host", value: cfg.toolHost }] : []), ...(cfg.park ? [{ key: "runner_park", value: "1" }] : []), ...(cfg.jobWorkers ? [{ key: "job_host", value: "workers" }] : []), ...(cfg.admission ? [{ key: "task_admission", value: cfg.admission }] : []), ...(cfg.admissionLimit ? [{ key: "task_admission_limit", value: cfg.admissionLimit }] : [])], "loadtest");
  await q.run(q.k.insertInto("main.build_envs").values({ id: "lt-k8s", label: "load test cluster", kind: "kubernetes", enabled: 1, slots: cfg.tasks + 20, key_hash: "none", created_at: now(),
    settings: JSON.stringify({ image: "loadtest/autocraft:fake", toolchainImages: { "rust-stable": "loadtest/toolchain:fake" }, workspaceSlots: cfg.tasks + 20, workspaceCpuRequest: "100m", workspaceMemoryRequest: "256Mi", cpuRequest: "100m", memoryRequest: "256Mi" }) }));
  for (const repo of repos) {
    await q.run(q.k.insertInto("main.repos").values({ name: repo, owner: OWNER, visibility: "public", default_branch: "main", synced_at: now() }));
    await q.run(q.k.insertInto("main.tracked_repos").values({ name: repo, added_by: "loadtest", added_at: now() }));
    const main = ghState.repos[repo]!.main;
    await q.run(q.k.insertInto("main.main_ci").values({ repo, head_sha: main, branch: "main", state: "green", failing: "[]", checks: JSON.stringify([{ name: "ci", state: "success", url: null }]), committed_at: now(), headline: "base", first_seen_at: now(), state_changed_at: now(), updated_at: now() }));
  }
  await reloadRepoOwners(db);
  const MAINT = "lt-maintainer";
  const logins = [MAINT, ...Array.from({ length: cfg.runners }, (_, i) => `lt-runner-${String(i + 1).padStart(2, "0")}`)];
  for (const [i, login] of logins.entries()) {
    await q.run(q.k.insertInto("main.access").values({ login, role: i === 0 ? "operator" : "maintainer", added_by: "loadtest", added_at: now(), github_id: 9_000_000 + i }));
    await q.run(q.k.insertInto("main.user_tokens").values({ login, github_id: 9_000_000 + i, token_enc: "loadtest", updated_at: now() }));
  }
  const refreshPermissions = async () => {
    const at = now();
    await q.run(q.k.insertInto("main.repo_permissions").values(logins.flatMap((login) => repos.map((repo) => ({ login, repo, permission: "write", checked_at: at }))))
      .onConflict((oc) => oc.columns(["login", "repo"]).doUpdateSet({ permission: "write", checked_at: at })));
  };
  await refreshPermissions();
  for (const it of items) {
    const head = ghState.repos[it.repo]!.prs[it.number]!;
    await q.run(q.k.insertInto("main.items").values({
      repo: it.repo, number: it.number, kind: "pr", state: "OPEN", title: `Change ${it.number}`, body: "A change for the load test.", author: "lt-author", author_type: "User",
      created_at: now(), updated_at: now(), is_draft: 0, labels: "[]", assignees: "[]", detail_level: "full", head_ref: `change-${it.number}`, head_oid: head, head_repo: `${OWNER}/${it.repo}`,
      base_ref: "main", maintainer_can_modify: 1, mergeable: "MERGEABLE", additions: 10, deletions: 2, changed_files: 1,
    }));
    await q.run(q.k.insertInto("main.pr_commits").values({ repo: it.repo, number: it.number, oid: head, committed_at: now(), author: "lt-author", first_seen_at: now() }));
    await emit(db, { item: it, at: now(), key: "opened", kind: "opened", itemKind: "pr" } as never);
  }
  const runners: { login: string; token: string }[] = [];
  for (const login of logins.slice(1)) {
    const { token, row } = await createToken(db, login, login, { kind: "runner" });
    await saveUserSettings(db, login, { manualOnly: false, repos: [] }, "loadtest");
    await saveRunnerMaxCalls(db, { tokenId: row.id, login, max: cfg.slots, now: Date.now() });
    runners.push({ login, token });
  }
  note(`seeded ${items.length} PRs, ${runners.length} runner credentials`);

  // ---- processes -------------------------------------------------------------------------------------------------------------
  const common: Record<string, string> = {
    PATH: `${bin}:${process.env.PATH}`, HOME: home, XDG_CACHE_HOME: join(home, ".cache"), XDG_CONFIG_HOME: join(home, ".config"), XDG_DATA_HOME: join(home, ".local/share"),
    AUTOCRAFT_DB_URL: PROC_DB_URL, AUTOCRAFT_REMOTE_TIME_SCALE: String(S), AUTOCRAFT_KUBE_FAKE: cluster.url, AUTOCRAFT_FIXUP_DIR: fixups,
    AUTOCRAFT_RUNNER_REPLICAS: "2", AUTOCRAFT_DASH_REPLICAS: "2", AUTOCRAFT_DEV_AUTH: "1", RIG_GH_STATE: ghStatePath, RIG_GH_LOG: join(logs, "gh.jsonl"),
    GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: `url.git://127.0.0.1:${gitPort}/.insteadOf`, GIT_CONFIG_VALUE_0: `https://github.com/${OWNER}/`,
    AUTOCRAFT_RUNNER_LOGS: mk(join(dir, "jobs")), AUTOCRAFT_DIFF_CACHE: mk(join(dir, "diffs")),
    ...(cfg.runnerJobs ? { AUTOCRAFT_RUNNER_JOBS: cfg.runnerJobs } : {}),
  };
  const spawnProc = (name: string, args: string[], env: Record<string, string> = {}, o: { nice?: number } = {}): ChildProcess => {
    const out = createWriteStream(join(logs, `${name}.log`), { flags: "a" });
    const p = spawn(o.nice ? "nice" : process.execPath, [...(o.nice ? ["-n", String(o.nice), process.execPath] : []), "--no-warnings", ...args], { cwd: ROOT, env: { ...common, ...env }, detached: true, stdio: ["ignore", "pipe", "pipe"] });
    p.stdout!.pipe(out, { end: false }); p.stderr!.pipe(out, { end: false });
    procs.set(name, { p, name });
    return p;
  };
  const waitHttp = async (url: string, ms = 90_000) => {
    const end = Date.now() + ms;
    while (Date.now() < end) { try { await fetch(url, { signal: AbortSignal.timeout(1000) }); return; } catch { await sleep(300); } }
    throw new Error(`${url} did not answer in ${ms / 1000} s`);
  };
  const dashPorts = [await freePort(), await freePort()];
  const startDash = async (i: number) => {
    spawnProc(`dashboard-${i + 1}`, ["src/cli.ts", "dash", "serve"], { AUTOCRAFT_LISTEN: `127.0.0.1:${dashPorts[i]}`, AUTOCRAFT_DEV_PERMS: join(dir, "perms.json") });
    await waitHttp(`http://127.0.0.1:${dashPorts[i]}/healthz`);
  };
  writeFileSync(join(dir, "perms.json"), "{}");
  await Promise.all([startDash(0), startDash(1)]);
  note(`dashboards on :${dashPorts.join(", :")}`);
  common.AUTOCRAFT_BASE_URL = `http://127.0.0.1:${dashPorts[0]}`;
  // The runners and the periodic copy: each process a generation of its own (runner-N, periodic-N, each with its own log). One that
  // exits without the test stopping it (a lease loss exits LOST_LEADER_EXIT, or a crash) is started again RESPAWN_MS later, as the
  // cluster restarts a pod; the faults that stop a runner start its replacement themselves.
  const { LOST_LEADER_EXIT } = await import("../../src/db/leader.ts");
  type ServiceProc = { role: "runner" | "periodic"; name: string; p: ChildProcess;
    /** The test stopped it (a fault, the --profile stop): its exit starts no other. */
    stopping: boolean };
  type Respawn = { at: number; role: ServiceProc["role"]; from: string; to: string | null; cause: "lease loss" | "crash" | "fault"; exit: string;
    /** Why the new process could not be started (the start threw), else undefined. */
    error?: string };
  /** A pod restart's stand-in: real ms, not scaled, as the leader lease (10 s) is not. */
  const RESPAWN_MS = 5000;
  const services: ServiceProc[] = [];
  const respawns: Respawn[] = [];
  const exitText = (p: ChildProcess) => p.signalCode ?? `code ${p.exitCode}`;
  const respawnText = (r: Respawn) => `${r.from} -> ${r.to ?? (r.error ? `(none: the start failed: ${r.error})` : "(none: the run ended first)")} at ${Math.round((r.at - t0) / 1000)} s (${r.cause}, ${r.exit})`;
  let runnerGen = 0, periodicGen = 0;
  const startService = (role: ServiceProc["role"]): ServiceProc => {
    const name = role === "runner" ? `runner-${++runnerGen}` : `periodic-${++periodicGen}`;
    const p = role === "runner"
      ? spawnProc(name, [...(a.profile ? ["--cpu-prof", `--cpu-prof-dir=${mk(join(dir, "profiles"))}`, `--cpu-prof-name=${name}.cpuprofile`] : []), "src/cli.ts", "runner", "serve"], { AUTOCRAFT_LOCK_DIR: mk(join(dir, `lock-${runnerGen}`)), AUTOCRAFT_WORKER_LISTEN: "127.0.0.1:0", AUTOCRAFT_STOP_TIMEOUT: "20" })
      : spawnProc(name, ["src/cli.ts", "periodic", process.execPath, "-e", "setInterval(() => {}, 1 << 30)"]);
    const s: ServiceProc = { role, name, p, stopping: false };
    services.push(s);
    p.once("exit", (code) => {
      if (s.stopping || rigStopping) return;
      procs.delete(name);
      const r: Respawn = { at: Date.now(), role, from: name, to: null, cause: code === LOST_LEADER_EXIT ? "lease loss" : "crash", exit: exitText(p) };
      respawns.push(r);
      note(`${name} exited on its own with ${r.exit} (${r.cause}); a new ${role} starts in ${RESPAWN_MS / 1000} s; see ${join(logs, `${name}.log`)}`);
      const t = setTimeout(() => {
        respawnTimers.delete(t);
        if (rigStopping) return;
        // A throw here (a directory that cannot be made, a spawn that fails) would be an uncaught exception from a timer, outside
        // the try/finally that cleans up: record it, and a check fails on it.
        try {
          r.to = startService(role).name;
        } catch (e) {
          r.error = (e as Error).message;
        }
        note(`respawn: ${respawnText(r)}`);
      }, RESPAWN_MS);
      respawnTimers.add(t);
    });
    return s;
  };
  startService("runner");
  await sleep(3000);
  startService("runner");
  startService("periodic");
  // Job workers (--job-workers): each a process of its own, numbered by generation as the runners are, whose holder (the lease holder
  // and its `job_workers` row) is `<host>:<pid>`. Their jobs' logs go to <dir>/jobs (AUTOCRAFT_RUNNER_LOGS), their own to logs/.
  type JobWorkerProc = { name: string; p: ChildProcess; holder: string; stopping: boolean };
  const liveWorkers: JobWorkerProc[] = [];
  /** Workers that exited without the test stopping them (a crash, or exit 1 after a stuck job): a check fails on any. */
  const workerExits: string[] = [];
  let jobWorkerGen = 0;
  const startJobWorker = (): JobWorkerProc => {
    const name = `jobworker-${++jobWorkerGen}`;
    const p = spawnProc(name, ["src/cli.ts", "jobworker", "serve"], { AUTOCRAFT_LOCK_DIR: mk(join(dir, `lock-${name}`)), AUTOCRAFT_STOP_TIMEOUT: "20" });
    const w: JobWorkerProc = { name, p, holder: `${hostname()}:${p.pid}`, stopping: false };
    liveWorkers.push(w);
    p.once("exit", (code, signal) => {
      if (w.stopping) return;
      workerExits.push(`${name} (${w.holder}) exited on its own with ${signal ?? `code ${code}`}`);
      note(`job worker ${name} (${w.holder}) exited on its own with ${signal ?? `code ${code}`}; see ${join(logs, `${name}.log`)}`);
      const i = liveWorkers.indexOf(w);
      if (i >= 0) liveWorkers.splice(i, 1);
    });
    return w;
  };
  /** Waits until each of `holders` has its row in `job_workers` (its first beat); throws after `ms`. */
  const waitJobWorkers = async (holders: string[], ms = 90_000): Promise<void> => {
    const end = Date.now() + ms;
    for (;;) {
      const rows = await q.all(q.k.selectFrom("job_workers").select("id").where("id", "in", holders)).catch(() => []);
      if (rows.length >= holders.length) return;
      if (Date.now() > end) throw new Error(`job workers ${holders.filter((h) => !rows.some((r) => r.id === h)).join(", ")} did not beat in ${ms / 1000} s; see ${logs}`);
      await sleep(500);
    }
  };
  for (let i = 0; i < cfg.jobWorkers; i++) startJobWorker();

  // Task Runners: real worker/autocraft.mjs, each its own login and process group, at nice 10 (on people's machines in production).
  const scaleHarness = readFileSync(join(HERE, "fake-harness.mjs"), "utf8").replace("const SCALE = null;", `const SCALE = ${JSON.stringify({
    reply: JSON.stringify({ outcome: "replied", summary: "The change does what its title says; no problem found.", findings: [], recommendation: { text: "Merge it.", commands: ["merge"] } }),
    delayMs: CALL_MS, ledger: `http://127.0.0.1:${ledgerPort}`, toolsPerMin: cfg.toolsPerMin,
  })};`);
  const trs: { i: number; login: string; env: Record<string, string>; proc: ChildProcess | null }[] = [];
  const startRunner = (r: (typeof trs)[number]) => { r.proc = spawnProc(`taskrunner-${r.i + 1}`, ["worker/autocraft.mjs", "work"], r.env, { nice: 10 }); };
  for (const [i, r] of runners.entries()) {
    const hd = mk(join(dir, "taskrunners", `t${i + 1}`));
    const cfgDir = mk(join(hd, "config")), hbin = mk(join(hd, "bin"));
    writeFileSync(join(hbin, "claude"), scaleHarness, { mode: 0o755 });
    const server = `http://127.0.0.1:${dashPorts[i % 2]}`;
    mk(join(cfgDir, "autocraft-runner"));
    writeFileSync(join(cfgDir, "autocraft-runner", "config.json"), JSON.stringify({ server, harness: "claude", claudeToken: "loadtest-fake-token" }), { mode: 0o600 });
    writeFileSync(join(cfgDir, "autocraft-runner", "credentials.json"), JSON.stringify({ server, credential: r.token, label: r.login, state: "approved" }), { mode: 0o600 });
    const env = {
      PATH: `${bin}:${process.env.PATH}`, HOME: mk(join(hd, "home")), XDG_CONFIG_HOME: cfgDir, XDG_CACHE_HOME: mk(join(hd, "cache")), AUTOCRAFT_RUNNER_CLAUDE_BIN: join(hbin, "claude"),
      AUTOCRAFT_REMOTE_TIME_SCALE: String(S), NODE_OPTIONS: `--import=${join(HERE, "preload.mjs")}`,
      GIT_CONFIG_COUNT: common.GIT_CONFIG_COUNT!, GIT_CONFIG_KEY_0: common.GIT_CONFIG_KEY_0!, GIT_CONFIG_VALUE_0: common.GIT_CONFIG_VALUE_0!,
    };
    const tr = { i, login: r.login, env: env as Record<string, string>, proc: null };
    trs.push(tr);
    startRunner(tr);
  }
  // Wait for the Task Runners to report ready.
  for (let end = Date.now() + 90_000; Date.now() < end; await sleep(1000)) {
    const n = Number((await raw<{ n: unknown }>("SELECT count(*) AS n FROM remote_helpers WHERE readiness = 'ready'"))[0]?.n ?? 0);
    if (n >= runners.length) break;
  }
  const ready = Number((await raw<{ n: unknown }>("SELECT count(*) AS n FROM remote_helpers WHERE readiness = 'ready'"))[0]?.n ?? 0);
  note(`${ready} of ${runners.length} Task Runners ready`);
  if (ready === 0) {
    const r = await raw("SELECT readiness, reason, last_error FROM remote_helpers LIMIT 3");
    throw new Error(`no Task Runner became ready: ${JSON.stringify(r)}; see ${logs}`);
  }
  const permTimer = setInterval(() => void refreshPermissions().catch(() => {}), 30_000);
  if (cfg.jobWorkers) {
    await waitJobWorkers(liveWorkers.map((w) => w.holder));
    note(`${cfg.jobWorkers} job workers beat (${liveWorkers.map((w) => w.holder).join(", ")})`);
  }

  // ---- sampling --------------------------------------------------------------------------------------------------------------
  const { sampleLocks } = await import("../../src/db/lock-sample.ts");
  const { scaleOf } = await import("../../src/runner/scale.ts");
  const { INFRA_ERROR, JOB_HOLD_MS, JOB_WORKER_FRESH_MS, RUNNER_CRASH_LIMIT, RUNNER_STOPPED } = await import("../../src/data/jobs/index.ts");
  const { POLL_MS: WORKER_POLL_MS } = await import("../../src/jobworker/main.ts");
  type Sample = { t: number; waiters: number; oldestWaitMs: number | null; connections: number; byApp: Record<string, number>; running: number; queued: number; done: number; slots: number; runningJobs: number; taskJobs: number; heldWaiting: number; parked: number; inFlight: number;
    /** Job workers that beat within JOB_WORKER_FRESH_MS, and the worst event-loop delay (ms) and largest memory (MB) their rows report. */
    jobWorkers: number; workerLag: number; workerRss: number };
  const samples: Sample[] = [];
  const marks = new Map<string, ReturnType<typeof scaleOf>>();
  const heldSince = new Map<number, number>();
  let longestHeld = 0;
  /** The worst event-loop delay a pool worker reported (ms, p99 over one beat). */
  let workerLagMs = 0;
  const sample = async () => {
    const t = Date.now();
    const [lock, counts, held, mark, capacity, workers] = await Promise.all([
      sampleLocks(db).catch(() => null),
      raw<{ running: unknown; queued: unknown; done: unknown; slots: unknown; jobs: unknown; taskjobs: unknown; parked: unknown; inflight: unknown }>(`SELECT
        (SELECT count(*) FROM task_runs WHERE ended_at IS NULL) AS running,
        (SELECT count(*) FROM tasks WHERE state = 'queued') AS queued,
        (SELECT count(*) FROM tasks WHERE state IN ('done', 'cancelled')) AS done,
        (SELECT count(*) * ${cfg.slots} FROM remote_helpers WHERE readiness = 'ready' AND reported_at > ${Date.now() - 60_000}) AS slots,
        (SELECT count(*) FROM jobs WHERE state = 'running') AS jobs,
        (SELECT count(*) FROM jobs WHERE state = 'running' AND step = 'task') AS taskjobs,
        (SELECT count(*) FROM jobs WHERE state = 'waiting') AS parked,
        (SELECT count(*) FROM jobs WHERE step = 'task' AND (state IN ('running', 'waiting') OR (state = 'queued' AND resumes > 0))) AS inflight`),
      // A running task job whose run has no call yet or a call no Task Runner holds: it waits (a pod, a runner) holding a job. With
      // parking a call a Task Runner runs is a wait too.
      raw<{ id: unknown }>(`SELECT j.id FROM jobs j JOIN task_runs r ON r.ended_at IS NULL AND r.task_id::text = j.params::json->>'task'
        LEFT JOIN remote_calls c ON c.id::text = r.call_id
        WHERE j.state = 'running' AND j.step = 'task' AND (c.id IS NULL OR c.state ${cfg.park ? "IN ('queued', 'leased')" : "= 'queued'"})`).catch(() => []),
      raw<{ value: string }>("SELECT value FROM lane_state WHERE kind = 'mark' AND step = 'scale' LIMIT 1").catch(() => []),
      // The worker pool's reading in the job capacity mark: its workers' worst event-loop delay (p99 over each beat).
      raw<{ value: string }>("SELECT value FROM lane_state WHERE kind = 'mark' AND step = 'job_capacity' LIMIT 1").catch(() => []),
      // The job workers' rows: a killed worker's row stays until JOB_WORKER_GONE_MS, so only those that beat lately count.
      cfg.jobWorkers ? raw<{ n: unknown; lag: unknown; rss: unknown }>(`SELECT count(*) AS n, max(lag_ms) AS lag, max(rss_mb) AS rss FROM job_workers WHERE beat_at >= '${new Date(t - JOB_WORKER_FRESH_MS).toISOString()}'`).catch(() => []) : [],
    ]);
    const ids = new Set(held.map((h) => Number(h.id)));
    for (const id of heldSince.keys()) if (!ids.has(id)) heldSince.delete(id);
    for (const id of ids) { const s = heldSince.get(id) ?? t; heldSince.set(id, s); longestHeld = Math.max(longestHeld, t - s); }
    const c = counts[0]!;
    samples.push({
      t, waiters: lock?.waiters ?? 0, oldestWaitMs: lock?.oldestWaitMs ?? null, connections: lock?.connections ?? 0,
      byApp: Object.fromEntries(Object.entries(lock?.byApp ?? {}).map(([k, v]) => [k.replace(/^autocraft-/, ""), v.n])),
      running: Number(c.running), queued: Number(c.queued), done: Number(c.done), slots: Number(c.slots), runningJobs: Number(c.jobs), taskJobs: Number(c.taskjobs), heldWaiting: ids.size, parked: Number(c.parked), inFlight: Number(c.inflight),
      jobWorkers: Number(workers[0]?.n ?? 0), workerLag: Number(workers[0]?.lag ?? 0), workerRss: Number(workers[0]?.rss ?? 0),
    });
    try { workerLagMs = Math.max(workerLagMs, Number((JSON.parse(capacity[0]?.value ?? "{}") as { pool?: { lagMs?: number } }).pool?.lagMs ?? 0)); } catch { /* no reading yet */ }
    const m = scaleOf(mark[0]?.value);
    if (m) marks.set(m.at, m);
  };
  const sampleTimer = setInterval(() => void sample().catch((e: Error) => note(`sample: ${e.message}`)), 1000);

  // ---- the load: a review on every PR, asked by one maintainer at once ------------------------------------------------------
  const { request } = await import("../../src/commands/request.ts");
  const { canAct, canActMany, permKey, PERM_READ_TTL } = await import("../../src/data/access/index.ts");
  // The instance stays on the box identity for the whole run: the processes read and write through the fake gh only under it,
  // as it needs no installation token. Commands need the GitHub App identity (the act rule), so only the requests' act check
  // counts the identity as the app's: login, role and cached write permission are checked as the request store does, and only
  // the box-identity refusal is skipped.
  const store = {
    refusal: async (d: typeof db, login: string, repo: string, at: string) => {
      const canWrite = async (r: string): Promise<boolean> =>
        (await canActMany(d, [{ login, repo: r }], { identity: "app", mode: "cached", maxAgeMs: PERM_READ_TTL, now: Date.parse(at) })).get(permKey(login, r))?.ok === true;
      const why = await canAct(d, { login, canWrite }, repo, { identity: "app" });
      if (!why) return null;
      return { code: why === "no-login" ? "not-signed-in" as const : "no-write-access" as const, line: `act rule refused ${login} on ${repo}: ${why}`, ...(why === "no-write" && { noWrite: true }) };
    },
  };
  const loadAt = Date.now();
  let refused = 0;
  await Promise.all(items.map(async (it, i) => {
    await sleep(i * 5);
    const r = await request(db, { actor: { login: MAINT, githubId: 9_000_000 }, on: it, items: [], text: "review", via: "dashboard", at: now() } as never, { store }).catch((e: Error) => ({ kind: "refused", line: e.message }));
    if ((r as { kind: string }).kind === "refused") { refused++; if (refused <= 3) note(`review on ${it.repo}#${it.number} refused: ${JSON.stringify(r).slice(0, 300)}`); }
  }));
  note(`asked ${items.length - refused} reviews (${refused} refused) in ${Math.round((Date.now() - loadAt) / 1000)} s`);

  // ---- faults ----------------------------------------------------------------------------------------------------------------
  const faults: string[] = [];
  const leaderPid = async (): Promise<string | null> => {
    const r = await raw<{ holder: string }>("SELECT holder FROM leader_leases WHERE role = 'runner'").catch(() => []);
    return r[0]?.holder ?? null;
  };
  /** The live runner process whose pid the lease's holder names (holder is host:pid). */
  const leaderService = async (): Promise<ServiceProc | null> => {
    const h = await leaderPid();
    const pid = Number(h?.split(":").pop());
    return services.find((s) => s.role === "runner" && s.p.pid === pid && s.p.exitCode === null && s.p.signalCode === null) ?? null;
  };
  /** SIGKILL to a process and every process below it, as a lost pod or node ends them (job processes run in groups of their own). */
  const killTree = (pid: number) => {
    const kids = new Map<number, number[]>();
    for (const l of execFileSync("ps", ["-e", "-o", "pid=,ppid="], { encoding: "utf8" }).trim().split("\n")) {
      const [c, pp] = l.trim().split(/\s+/).map(Number);
      kids.set(pp!, [...(kids.get(pp!) ?? []), c!]);
    }
    const all: number[] = [];
    for (const todo = [pid]; todo.length;) { const x = todo.pop()!; all.push(x); todo.push(...(kids.get(x) ?? [])); }
    for (const x of all) { try { process.kill(x, "SIGKILL"); } catch { /* gone */ } }
  };
  const fault = (l: string) => { faults.push(`${Math.round((Date.now() - t0) / 1000)} s: ${l}`); note(`fault: ${l}`); };
  /**
   * How long a runner fault waits for a leader: a takeover, or a pair that both lost their leases and were started again, which
   * takes the respawn delay, their start and the lease's expiry (10 s).
   */
  const LEADER_WAIT_MS = 60_000;
  /** Stops the runner leader with `signal` and starts another runner in its place; returns why it was skipped when there is no leader. */
  const restartRunner = async (signal: NodeJS.Signals): Promise<string | void> => {
    let s = await leaderService();
    for (const end = Date.now() + LEADER_WAIT_MS; !s && Date.now() < end;) { await sleep(1000); s = await leaderService(); }
    if (!s) { fault(`runner ${signal}: no leader process found in ${LEADER_WAIT_MS / 1000} s`); return "no runner leader process found"; }
    s.stopping = true;
    const { p, name } = s;
    fault(`runner leader ${name} ${signal}`);
    if (signal === "SIGKILL") killTree(p.pid!);
    else { try { process.kill(p.pid!, signal); } catch { /* gone */ } }
    await exited(p);
    procs.delete(name);
    if (rigStopping) return;
    const r: Respawn = { at: Date.now(), role: "runner", from: name, to: startService("runner").name, cause: "fault", exit: exitText(p) };
    respawns.push(r);
    note(`respawn: ${respawnText(r)}`);
  };
  // Every scheduled fault: when it was due, started and ended, and why it threw or was skipped (it found no target). A check fails
  // on one that did not start before the run ended, did not end, threw or was skipped.
  type ScheduledFault = { name: string; dueAt: number; startedAt: number | null; endedAt: number | null; error: string | null; skipped: string | null; done: Promise<void> | null };
  const scheduled: ScheduledFault[] = [];
  const timers: NodeJS.Timeout[] = [];
  /** Runs fault `f` `ms` from now; `f` returns a reason when it found nothing to act on. */
  const at = (name: string, ms: number, f: () => Promise<string | void> | string | void) => {
    const sf: ScheduledFault = { name, dueAt: Date.now() + ms, startedAt: null, endedAt: null, error: null, skipped: null, done: null };
    scheduled.push(sf);
    timers.push(setTimeout(() => {
      sf.startedAt = Date.now();
      sf.done = Promise.resolve().then(f).then((skip) => { if (typeof skip === "string") sf.skipped = skip; }, (e: Error) => { sf.error = e.message; note(`fault ${name} failed: ${e.message}`); })
        .finally(() => { sf.endedAt = Date.now(); });
    }, ms));
  };
  const span = cfg.maxMinutes * 60_000;
  // Job worker faults (--job-workers). At each one the jobs running under the worker's lease are noted with their claim number
  // (`hold_epoch`; for a SIGKILL read after the kill, as the dead holder cannot change them); the watcher reads them every WATCH_MS
  // until each is claimed again (running under a higher claim number), or parks or ends (dropped: the worker's own stop parked or
  // ended it). Its lease's loss is the kill time for a SIGKILL, and for a SIGTERM the first reading that sees the job given back, or
  // the worker's exit when the job still runs in its name then (not given back: its lease runs out instead). The gap counts from
  // that loss, or from when another worker could run it if none did at the loss (one worker: until its replacement beat, for a
  // SIGKILL only when that is later than the lease's expiry).
  type WorkerFault = { at: number; signal: "SIGKILL" | "SIGTERM"; target: string; holder: string; jobs: number; othersFrom: number | null;
    /** When the stopped worker's process had exited. */
    exitedAt: number | null;
    /** Why a SIGTERM stop was not a clean one (exit 0 within the stop timeout and its margin), else null. */
    stopFailed: string | null };
  type LostJob = { id: number; fault: WorkerFault; epoch: number; lostAt: number | null; claimedAt: number | null; dropped: string | null;
    /** A SIGTERM stop exited with the job still running in the stopped worker's name. */
    notGivenBack: boolean };
  const workerFaults: WorkerFault[] = [];
  const lostJobs: LostJob[] = [];
  /** Worker faults that threw, and lease reads that failed: what a note says, kept for a check. */
  const workerFaultErrors: string[] = [];
  const WATCH_MS = 500;
  const exited = (p: ChildProcess) => new Promise((r) => (p.exitCode !== null || p.signalCode !== null ? r(null) : p.once("exit", r)));
  const heldBy = async (w: JobWorkerProc): Promise<{ id: unknown; hold_epoch: unknown }[]> => {
    try {
      return await q.all(q.k.selectFrom("jobs").select(["id", "hold_epoch"]).where("state", "=", "running").where("held_by", "=", w.holder));
    } catch (e) {
      workerFaultErrors.push(`the jobs held by ${w.name} were not read: ${(e as Error).message}`);
      return [];
    }
  };
  /**
   * Stops worker `w` with `signal`, notes the jobs it holds, waits for its exit (a SIGTERM gets its stop timeout and a margin, then
   * SIGKILL) and drops it from the live ones. A SIGKILL is sent before the jobs are read, a SIGTERM after: the stopping worker may
   * still claim one between its read and the signal, which that read then misses.
   */
  const stopJobWorker = async (w: JobWorkerProc, signal: WorkerFault["signal"]): Promise<WorkerFault> => {
    const t = Date.now();
    w.stopping = true;
    let held: Awaited<ReturnType<typeof heldBy>>;
    if (signal === "SIGKILL") {
      killTree(w.p.pid!);
      held = await heldBy(w);
    } else {
      held = await heldBy(w);
      try { process.kill(w.p.pid!, "SIGTERM"); } catch { /* gone */ }
    }
    const f: WorkerFault = { at: t, signal, target: w.name, holder: w.holder, jobs: held.length, othersFrom: null, exitedAt: null, stopFailed: null };
    workerFaults.push(f);
    for (const r of held) lostJobs.push({ id: Number(r.id), fault: f, epoch: Number(r.hold_epoch), lostAt: signal === "SIGKILL" ? t : null, claimedAt: null, dropped: null, notGivenBack: false });
    fault(`job worker ${w.name} (${w.holder}) ${signal} with ${held.length} running jobs`);
    const late = await Promise.race([exited(w.p).then(() => false), sleep(40_000).then(() => true)]);
    if (late) {
      note(`job worker ${w.name} did not stop in 40 s; SIGKILL`);
      killTree(w.p.pid!);
      await exited(w.p);
    }
    f.exitedAt = Date.now();
    if (signal === "SIGTERM" && (late || w.p.exitCode !== 0)) f.stopFailed = late ? "did not stop in 40 s" : `exited with ${w.p.signalCode ?? `code ${w.p.exitCode}`}`;
    procs.delete(w.name);
    const i = liveWorkers.indexOf(w);
    if (i >= 0) liveWorkers.splice(i, 1);
    if (liveWorkers.length) f.othersFrom = f.at;
    return f;
  };
  /** Starts a worker in place of the one fault `f` stopped and waits for its first beat. */
  const replaceJobWorker = async (f: WorkerFault) => {
    const r = startJobWorker();
    await waitJobWorkers([r.holder]);
    f.othersFrom ??= Date.now();
    note(`job worker ${r.name} (${r.holder}) beats in place of ${f.target}`);
  };
  // One SIGKILL (a lost pod: the worker and its isolated job processes) of the worker that runs the most jobs, replaced a scaled minute later.
  const killWorker = async (): Promise<string | void> => {
    const counts = new Map((await q.all(q.k.selectFrom("jobs").select(["held_by", (eb) => eb.fn.countAll<number>().as("n")]).where("state", "=", "running").groupBy("held_by"))).map((r) => [r.held_by, Number(r.n)]));
    const w = [...liveWorkers].sort((x, y) => (counts.get(y.holder) ?? 0) - (counts.get(x.holder) ?? 0))[0];
    if (!w) { fault("job worker SIGKILL: no live job worker"); return "no live job worker"; }
    const f = await stopJobWorker(w, "SIGKILL");
    await sleep(sc(60_000));
    await replaceJobWorker(f);
  };
  // A rolling SIGTERM restart (a deploy): one worker at a time, each replaced and beating before the next stops.
  const rollWorkers = async (): Promise<string | void> => {
    if (!liveWorkers.length) { fault("job worker rolling restart: no live job worker"); return "no live job worker"; }
    for (const w of [...liveWorkers]) {
      if (!liveWorkers.includes(w)) continue; // it exited on its own meanwhile
      await replaceJobWorker(await stopJobWorker(w, "SIGTERM"));
    }
  };
  /** Worker faults run one after the other, so a rolling restart does not start while a killed worker's replacement is still to come. */
  let workerOps: Promise<string | void> = Promise.resolve();
  const serialWorker = (name: string, f: () => Promise<string | void>) => () => {
    const run = async () => {
      try { return await f(); } catch (e) { workerFaultErrors.push(`${name} failed: ${(e as Error).message}`); throw e; }
    };
    return (workerOps = workerOps.then(run, run));
  };
  const watchLost = async () => {
    const open = lostJobs.filter((j) => j.claimedAt === null && j.dropped === null);
    if (!open.length) return;
    const t = Date.now();
    const rows = new Map((await q.all(q.k.selectFrom("jobs").select(["id", "state", "held_by", "hold_epoch"]).where("id", "in", [...new Set(open.map((j) => j.id))]))).map((r) => [Number(r.id), r]));
    for (const j of open) {
      const r = rows.get(j.id);
      if (r && Number(r.hold_epoch) > j.epoch) { j.lostAt ??= t; j.claimedAt = t; }
      else if (r?.state === "running" && r.held_by === j.fault.holder) {
        // The stopping worker is gone and the job still runs in its name: it did not give the job back (read after its exit).
        if (j.fault.signal === "SIGTERM" && j.fault.exitedAt !== null && t > j.fault.exitedAt) { j.notGivenBack = true; j.lostAt ??= j.fault.exitedAt; }
        continue;
      }
      else if (r?.state === "queued" || r?.state === "running") j.lostAt ??= t;
      else j.dropped = r?.state ?? "gone";
    }
  };
  // One read at a time: a read slower than WATCH_MS must not let an older one apply its reading after a newer one.
  // Widened by hand: it is assigned in watchTick, which TypeScript does not see, so it would narrow it to null.
  let watchRun = null as Promise<void> | null;
  /** The message of the last lease read when it failed (cleared by the next that works); a check fails on it at the end. */
  let watchError: string | null = null;
  const watchTick = (): Promise<void> => (watchRun ??= watchLost().then(() => { watchError = null; }, (e: Error) => { watchError = e.message; note(`lease watch: ${e.message}`); }).finally(() => { watchRun = null; }));
  const watchTimer = cfg.jobWorkers ? setInterval(() => void watchTick(), WATCH_MS) : null;
  // The faults run inside a window that leaves the work a fault interrupts time to finish (a pod start and the longest call, and a
  // margin) before the run's end, t0 + span. Their times count from now, after the setup, so the window is the time left, not the span:
  // counted from the span, a setup longer than the window's last fifth pushed the last faults past the end, where they never ran.
  // The first rolling restart is due 10 scaled minutes in, so when less than that is left after the setup, the faults due after
  // t0 + span do not start (a check fails on them, unless every task had ended before they were due).
  const window = Math.max(sc(10 * 60_000), t0 + span - Date.now() - (POD_START_MS + CALL_MS[1] + 20_000));
  if (cfg.faults && cfg.jobWorkers) {
    // Rolling runner restart every 10 scaled minutes; one leader SIGKILL; one job worker SIGKILL; one rolling job worker restart.
    // Neither the dashboards nor the Task Runners are hit: every call and tool call must end done.
    for (let ms = sc(10 * 60_000); ms <= window; ms += sc(10 * 60_000)) at("runner rolling restart", ms, () => restartRunner("SIGTERM"));
    at("runner leader SIGKILL", Math.round(window * 0.35), () => restartRunner("SIGKILL"));
    at("job worker SIGKILL", Math.round(window * 0.55), serialWorker("job worker SIGKILL", killWorker));
    at("job worker rolling restart", Math.round(window * 0.8), serialWorker("job worker rolling restart", rollWorkers));
  } else if (cfg.faults) {
    // Rolling runner restart every 10 scaled minutes; one leader SIGKILL; one dashboard restart; one Task Runner SIGKILL.
    for (let ms = sc(10 * 60_000); ms <= window; ms += sc(10 * 60_000)) at("runner rolling restart", ms, () => restartRunner("SIGTERM"));
    at("runner leader SIGKILL", Math.round(window * 0.35), () => restartRunner("SIGKILL"));
    at("dashboard restart", Math.round(window * 0.3), async () => {
      fault("dashboard-2 restart");
      const { p } = procs.get("dashboard-2")!;
      p.kill("SIGTERM");
      await new Promise((r) => (p.exitCode !== null ? r(null) : p.once("exit", r)));
      await startDash(1);
    });
    at("Task Runner SIGKILL", Math.round(window * 0.7), async () => {
      const tr = trs[0]!;
      fault(`Task Runner ${tr.login} SIGKILL, back after ${sc(60_000) / 1000} s`);
      killTree(tr.proc!.pid!);
      await sleep(sc(60_000));
      startRunner(tr);
    });
    // A worker SIGKILL fault is not built yet: not a scheduled fault, so no check counts it as one that ran.
    note("worker SIGKILL fault: not built into the load test yet; none is scheduled");
  }
  if (scheduled.length) {
    note(`faults: setup took ${Math.round((Date.now() - t0) / 1000)} s, the run ends at ${span / 1000} s; due at ${scheduled.map((f) => `${f.name} ${Math.round((f.dueAt - t0) / 1000)} s`).join(", ")}`);
  }

  // ---- run until every task ended or the time is up -----------------------------------------------------------------------------
  const end = t0 + span;
  let last = 0;
  /** The loop ended because every task had ended, not because the time was up: a fault not due yet then is not a failure. */
  let tasksEnded = false;
  while (Date.now() < end) {
    await sleep(2000);
    const s = samples.at(-1);
    if (!s) continue;
    if (Date.now() - last > 20_000) { last = Date.now(); note(`tasks: ${s.done} ended, ${s.running} running, ${s.queued} queued; jobs ${s.runningJobs}; writer waiters ${s.waiters}; connections ${s.connections}`); }
    if (s.done >= items.length - refused && Date.now() - loadAt > 10_000) { tasksEnded = true; break; }
  }
  // A fault that has not started does not run (a check fails on it); one that has is waited for (its stop, its replacement's beat),
  // while the watcher and the sampler go on, so nothing it does lands after the final reading or on a closed database. The wait is
  // bounded by the longest a started fault may take: a runner fault's leader wait and the runner's stop, or the job worker faults
  // queued one after the other, each worker's stop (40 s) and its replacement's first beat (90 s), and a margin. A fault still
  // running then is stuck, and a check fails on it.
  for (const t of timers) clearTimeout(t);
  const FAULT_END_MS = Math.max(LEADER_WAIT_MS + 40_000, sc(60_000) + (cfg.jobWorkers + 1) * (40_000 + 90_000)) + 30_000;
  const running = scheduled.flatMap((f) => (f.done && f.endedAt === null ? [f.done] : []));
  if (running.length) await Promise.race([Promise.all(running), sleep(FAULT_END_MS)]);
  // The measurement ends here: a runner or periodic process that exits from now on is not started again.
  stopRespawns();
  clearInterval(sampleTimer); clearInterval(permTimer);
  if (watchTimer) {
    clearInterval(watchTimer);
    await watchRun;
    await watchTick();
  }
  const watchEnd = Date.now();
  if (a.profile) {
    // A runner writes its profile when it stops: SIGTERM, and wait for it (its stop timeout is 20 s).
    const rs = services.filter((s) => s.role === "runner" && s.p.exitCode === null && s.p.signalCode === null);
    for (const s of rs) { s.stopping = true; try { process.kill(s.p.pid!, "SIGTERM"); } catch { /* gone */ } }
    await Promise.race([Promise.all(rs.map((s) => exited(s.p))), sleep(40_000)]);
  }
  await sample().catch(() => {});

  // ---- results ---------------------------------------------------------------------------------------------------------------
  const final = await raw<{ state: string; n: unknown }>("SELECT state, count(*) AS n FROM tasks GROUP BY state");
  const runEnds = await raw<{ kind: string; layer: string | null; n: unknown }>("SELECT coalesce(outcome, end_kind) AS kind, layer, count(*) AS n FROM task_runs WHERE ended_at IS NOT NULL GROUP BY 1, 2 ORDER BY 3 DESC");
  const calls = await raw<{ state: string; n: unknown }>("SELECT state, count(*) AS n FROM remote_calls GROUP BY state");
  const stoppedCalls = Number((await raw<{ n: unknown }>("SELECT count(*) AS n FROM remote_calls WHERE state = 'failed' AND error ILIKE '%runner stopped%'"))[0]?.n ?? 0);
  const failedCalls = await raw<{ error: string | null; n: unknown }>("SELECT left(coalesce(error, ''), 90) AS error, count(*) AS n FROM remote_calls WHERE state = 'failed' GROUP BY 1 ORDER BY 2 DESC LIMIT 5");
  const toolCalls = await raw<{ state: string; n: unknown }>(`SELECT state, count(*) AS n FROM workspace_calls WHERE tool IN ('shell', 'read', 'grep', 'edit') GROUP BY state ORDER BY 2 DESC`).catch(() => []);
  const toolFailed = await raw<{ error: string | null; n: unknown }>(`SELECT left(coalesce(result, ''), 110) AS error, count(*) AS n FROM workspace_calls WHERE tool IN ('shell', 'read', 'grep', 'edit') AND state <> 'done' GROUP BY 1 ORDER BY 2 DESC LIMIT 3`).catch(() => []);
  // A surviving worker that takes over a killed holder's workspace settles every running call but a shell command with a call number
  // as failed (src/build/workspace-relay.ts takeOver): those rows, and the harness's reports of them, are not a defect.
  const TAKEOVER_TEXT = "the runner restarted while this call ran";
  const takeoverRows = cfg.jobWorkers ? Number((await raw<{ n: unknown }>(`SELECT count(*) AS n FROM workspace_calls WHERE tool IN ('shell', 'read', 'grep', 'edit') AND state <> 'done' AND result ILIKE '%${TAKEOVER_TEXT}%'`).catch(() => []))[0]?.n ?? 0) : 0;
  const runErrors = await raw<{ error: string | null; n: unknown }>("SELECT left(coalesce(error, ''), 110) AS error, count(*) AS n FROM task_runs WHERE end_kind = 'infra' GROUP BY 1 ORDER BY 2 DESC LIMIT 5");
  // With job workers: task runs with a fault or an infra end, jobs that failed as a stopped runner, the crash limit or an infra error leaves them,
  // and task runs another job took over (`job_ends`: a job that resumes keeps its run and does not count).
  const runFaults = cfg.jobWorkers ? await raw<{ error: string | null; n: unknown }>("SELECT left(coalesce(error, fault, ''), 110) AS error, count(*) AS n FROM task_runs WHERE fault IS NOT NULL OR end_kind = 'infra' GROUP BY 1 ORDER BY 2 DESC") : [];
  const failedJobs = cfg.jobWorkers ? (await raw<{ id: unknown; step: string; error: string | null }>("SELECT id, step, error FROM jobs WHERE state = 'failed'")).filter((r) => r.error === RUNNER_STOPPED || r.error === RUNNER_CRASH_LIMIT || INFRA_ERROR.test(r.error ?? "")) : [];
  const runsTakenOver = cfg.jobWorkers ? Number((await raw<{ n: unknown }>("SELECT count(*) AS n FROM task_runs WHERE job_ends > 0"))[0]?.n ?? 0) : 0;
  await db.close?.();
  ledgerServer.close();
  await cluster.close();

  // Every process's log, those of runners a fault restarted included.
  const logText = Object.fromEntries(readdirSync(logs).filter((f) => f.endsWith(".log")).map((f) => [f.slice(0, -4), (() => { try { return readFileSync(join(logs, f), "utf8"); } catch { return ""; } })()]));
  const runnerStalls = Object.entries(logText).filter(([n]) => n.startsWith("runner-")).flatMap(([n, t]) => [...t.matchAll(/the event loop was blocked for ([\d.]+) s \(during ([^)]*)\)/g)].map((m) => ({ n, s: Number(m[1]), during: m[2]! })));
  const leaseLost = Object.entries(logText).flatMap(([n, t]) => (t.match(/.*lost the (runner|leader) lease.*/g) ?? []).map((l) => `${n}: ${l.slice(0, 200)}`));
  const workerStalls = (() => {
    try { return readdirSync(join(dir, "jobs")).filter((f) => /^worker-\d+\.log$/.test(f)).flatMap((f) => [...readFileSync(join(dir, "jobs", f), "utf8").matchAll(/event loop stalled (\d+) ms/g)].map((m) => Number(m[1]))); } catch { return []; }
  })();
  // Which worker took each workspace (the pool's workers log to the job logs, the job workers to logs/), and how often the runner
  // started another worker because every one lagged.
  const hostedOf = (text: string) => (text.match(/workspace host: serves workspace/g) ?? []).length;
  const hosted = [
    ...(() => {
      try { return readdirSync(join(dir, "jobs")).filter((f) => /^worker-\d+\.log$/.test(f)).map((f) => `${f.slice(0, -4)} ${hostedOf(readFileSync(join(dir, "jobs", f), "utf8"))}`); } catch { return []; }
    })(),
    ...Object.entries(logText).filter(([n]) => n.startsWith("jobworker-")).map(([n, t]) => `${n} ${hostedOf(t)}`),
  ];
  // The job workers log to logs/jobworker-*.log: their stalls count as the pool workers' do.
  const jobWorkerStalls = Object.entries(logText).filter(([n]) => n.startsWith("jobworker-")).flatMap(([, t]) => [...t.matchAll(/event loop stalled (\d+) ms/g)].map((m) => Number(m[1])));
  const lagSpawns = Object.values(logText).reduce((t, x) => t + (x.match(/every worker lags/g) ?? []).length, 0);
  const workerRestarts = Object.entries(logText).flatMap(([n, t]) => (t.match(/.*worker \d+ \(pid \d+\) restarts.*/g) ?? []).map((l) => `${n}: ${l.slice(0, 200)}`));
  const timeouts = Object.entries(logText).flatMap(([n, t]) => (t.match(/.*(lock timeout|canceling statement due to (lock|statement) timeout|timeout exceeded when trying to connect|Connection terminated due to connection timeout|too many clients).*/gi) ?? []).map((l) => `${n}: ${l.slice(0, 200)}`));
  // Serializable tries that ran again and writes that gave up, in every process: each logs its own (src/db/lock-stats.ts
  // noteSerialRetry, src/db/write-mode.ts SerializationGaveUp).
  const logged = (text: string): number => Object.values(logText).reduce((n, t) => n + t.split(text).length - 1, 0)
    + (() => { try { return execFileSync("grep", ["-rhc", text, join(dir, "jobs")], { encoding: "utf8" }).trim().split("\n").reduce((n, c) => n + Number(c || 0), 0); } catch { return 0; } })();
  // Each process logs a site's first try run again, then every 100th with the count since its last line (src/db/lock-stats.ts).
  const ranAgainIn = (text: string): number => [...text.matchAll(/serializable write ran again \((\d+) more/g)].reduce((n, m) => n + Number(m[1]), 0);
  const gaveUp = logged("serializable write gave up");
  const ranAgain = Object.values(logText).reduce((n, t) => n + ranAgainIn(t), 0)
    + (() => { try { return ranAgainIn(execFileSync("grep", ["-rhoE", "serializable write ran again \\([0-9]+ more", join(dir, "jobs")], { encoding: "utf8" })); } catch { return 0; } })();
  const jobLogTimeouts = (() => { try { return execFileSync("grep", ["-rlE", "lock timeout|timeout exceeded when trying to connect|too many clients", join(dir, "jobs")], { encoding: "utf8" }).trim().split("\n").filter(Boolean).length; } catch { return 0; } })();

  const after = (ms: number) => samples.filter((s) => s.t >= ms);
  const waitsMs = samples.map((s) => s.oldestWaitMs ?? 0);
  const markList = [...marks.values()].filter((m): m is NonNullable<typeof m> => !!m);
  const markWaitP50 = markList.map((m) => m.times.writer?.waitP50 ?? 0), markWaitP99 = markList.map((m) => m.times.writer?.waitP99 ?? 0), markWaitMax = markList.map((m) => m.times.writer?.waitMax ?? 0);
  // Every write transaction of the runner process, whatever it waited for (the writer lock, a domain or the write gate).
  const kinds = ["writer", "shared", "serializable"] as const;
  const txOf = (pick: (t: NonNullable<(typeof markList)[number]["times"]["writer"]>) => number) => markList.flatMap((m) => kinds.flatMap((k) => (m.times[k] ? [pick(m.times[k]!)] : [])));
  const serialRetries = markList.reduce((n, m) => n + (m.times.serialRetries ?? 0), 0), serialFailures = markList.reduce((n, m) => n + (m.times.serialFailures ?? 0), 0);
  const rejoins = markList.reduce((n, m) => n + (m.times.rejoins ?? 0), 0), itemRejoins = markList.reduce((n, m) => n + (m.times.itemRejoins ?? 0), 0);
  const txWrites = markList.reduce((n, m) => n + kinds.reduce((w, k) => w + (m.times[k]?.writes ?? 0), 0), 0);
  const rssPerTask = markList.filter((m) => m.rss.jobs.length).map((m) => m.rss.jobsMb / m.rss.jobs.length);
  const runnerLagP99 = markList.flatMap((m) => (m.lag ? [m.lag.p99] : [])), runnerLagMax = markList.flatMap((m) => (m.lag ? [m.lag.max] : []));
  // Idle-while-waiting per resource (src/sched/idle.ts): the most requests waiting at one reading, and the longest stretch of
  // readings with any. Reported, not a check: the scheduler plan's later PRs turn it into one.
  const { RESOURCES, idleText } = await import("../../src/sched/idle.ts");
  const idleOf = RESOURCES.map((k) => {
    const es = markList.flatMap((m) => (m.idle?.idle[k] ? [{ at: Date.parse(m.at), e: m.idle.idle[k]! }] : []));
    const longest = Math.max(0, ...es.map(({ at, e }) => (e.since ? at - Date.parse(e.since) : 0)));
    return { k, peak: Math.max(0, ...es.map(({ e }) => e.waiting)), longest, rules: [...new Set(es.flatMap(({ e }) => e.rules.map((r) => r.rule)))].slice(0, 3) };
  });
  const heldPeak = RESOURCES.flatMap((k) => {
    const n = Math.max(0, ...markList.map((m) => m.idle?.held[k]?.n ?? 0));
    return n ? [`${k} ${n}`] : [];
  });
  const lastIdle = markList.at(-1)?.idle;
  const toolsDone = Number((toolCalls.find((r) => r.state === "done") as { n: unknown } | undefined)?.n ?? 0);
  const toolsAll = toolCalls.reduce((t, r) => t + Number(r.n), 0);
  const base = samples.find((s) => s.t >= loadAt) ?? samples[0];
  const fixed = base ? base.connections : 0;
  const peakConn = Math.max(0, ...samples.map((s) => s.connections));
  const appPeak: Record<string, number> = {};
  for (const s of samples) for (const [k, v] of Object.entries(s.byApp)) appPeak[k] = Math.max(appPeak[k] ?? 0, v);
  // Connections growing with tasks: their slope against running jobs over the samples (least squares).
  const xs = samples.map((s) => s.runningJobs), ys = samples.map((s) => s.connections);
  const mx = xs.reduce((s, x) => s + x, 0) / (xs.length || 1), my = ys.reduce((s, y) => s + y, 0) / (ys.length || 1);
  const slope = xs.reduce((s, x, i) => s + (x - mx) * (ys[i]! - my), 0) / (xs.reduce((s, x) => s + (x - mx) ** 2, 0) || 1);
  // Tasks running against min(slots, open tasks), after the ramp (the first pod start plus a scaled minute).
  const rampEnd = loadAt + POD_START_MS + sc(60_000);
  let underSince: number | null = null, longestUnder = 0;
  const util: string[] = [];
  for (const s of after(rampEnd)) {
    const want = Math.min(s.slots, s.queued + s.running);
    if (want > 0 && s.running < 0.9 * want) { underSince ??= s.t; longestUnder = Math.max(longestUnder, s.t - underSince); } else underSince = null;
  }
  const step = Math.max(1, Math.floor(samples.length / 12));
  for (let i = 0; i < samples.length; i += step) {
    const s = samples[i]!;
    util.push(`${String(Math.round((s.t - t0) / 1000)).padStart(5)} s  running ${String(s.running).padStart(3)}  of min(slots ${s.slots}, open ${s.queued + s.running})  jobs ${s.runningJobs}  conns ${s.connections}  waiters ${s.waiters}`);
  }

  const n = (rows: { n: unknown }[]) => rows.map((r) => `${Object.entries(r).filter(([k, v]) => k !== "n" && v !== null).map(([, v]) => v).join("/") || "-"} ${Number(r.n)}`).join(", ");
  const fmt = (v: number | null) => (v === null ? "-" : v >= 1000 ? `${(v / 1000).toFixed(1)} s` : `${Math.round(v)} ms`);
  const pctOf = (part: number, all: number): string => (all > 0 ? `${((100 * part) / all).toFixed(2)}%` : "-");
  // Each job a worker fault took the lease of and that neither parked nor ended: the time from its lease's loss (or from when
  // another worker ran) to its next claim, or to the end of the run when nothing claimed it again.
  // The bound: a lease renewed just before a kill runs out JOB_HOLD_MS later; a worker's pass that reclaims it starts up to a poll
  // after the last one ended and takes WORKER_PASS_MS (the ends, the running jobs' states, the log copies and the parked jobs
  // before the reclaim; each query a round trip through the latency proxy, and a margin for a loaded machine); the watcher sees it
  // up to WATCH_MS later.
  const WORKER_PASS_MS = 2000 + 20 * cfg.dbLatencyMs;
  const GAP_MAX_MS = JOB_HOLD_MS + WORKER_POLL_MS + WORKER_PASS_MS + WATCH_MS;
  const gaps = lostJobs.filter((j) => j.dropped === null).map((j) => {
    // Another worker's first beat counts as the start only when no claim could come before it: with a SIGKILL, when it is later
    // than the lease's expiry (a lease runs out JOB_HOLD_MS after its last renewal, so the claim is no earlier than that).
    const others = j.fault.othersFrom ?? 0;
    const from = Math.max(j.lostAt ?? j.fault.at, j.fault.signal === "SIGKILL" && others <= j.fault.at + JOB_HOLD_MS ? 0 : others);
    return { id: j.id, target: j.fault.target, signal: j.fault.signal, claimed: j.claimedAt !== null, ms: Math.max(0, (j.claimedAt ?? watchEnd) - from) };
  });
  const longestGap = Math.max(0, ...gaps.map((g) => g.ms));
  const notDoneCalls = calls.filter((r) => r.state !== "done");
  const workerKills = workerFaults.filter((f) => f.signal === "SIGKILL").length, workerTerms = workerFaults.filter((f) => f.signal === "SIGTERM").length;
  const aliveWorkers = liveWorkers.filter((w) => w.p.exitCode === null && w.p.signalCode === null).length;
  const workerProblems = [...workerExits, ...workerFaultErrors, ...(watchError ? [`last lease read: ${watchError}`] : [])];
  const jobWorkerLagMs = Math.max(0, ...samples.map((s) => s.workerLag));
  const stopFailures = workerFaults.filter((f) => f.stopFailed !== null);
  const ungiven = lostJobs.filter((j) => j.notGivenBack);
  const takeoverErrors = [...ledger.toolErrorKinds].filter(([k]) => k.includes(TAKEOVER_TEXT)).reduce((t, [, v]) => t + v, 0);
  const killed = workerKills > 0;
  const allowedTakeoverRows = killed ? takeoverRows : 0, allowedTakeoverErrors = killed ? takeoverErrors : 0;
  const runFaultCount = runFaults.reduce((t, r) => t + Number(r.n), 0);
  const secs = (ms: number) => `${Math.round((ms - t0) / 1000)} s`;
  // When every task ended before a fault was due, the run was done: that fault is reported apart, not failed.
  const notDue = scheduled.filter((f) => f.startedAt === null && tasksEnded).map((f) => `${f.name} due at ${secs(f.dueAt)}`);
  const faultProblems = scheduled.flatMap((f) => {
    const what = `${f.name} due at ${secs(f.dueAt)}`;
    if (f.startedAt === null) return tasksEnded ? [] : [`${what} did not start: the run ended first`];
    if (f.endedAt === null) return [`${what} did not end within ${FAULT_END_MS / 1000} s of the run's end`];
    if (f.error !== null) return [`${what} threw: ${f.error.slice(0, 150)}`];
    if (f.skipped !== null) return [`${what} was skipped: ${f.skipped}`];
    return [];
  });
  const crashes = respawns.filter((r) => r.cause === "crash" || r.error !== undefined);
  const checks: [string, boolean, string][] = [
    ["no lock or connect timeout", timeouts.length === 0 && jobLogTimeouts === 0, `${timeouts.length} lines in process logs, ${jobLogTimeouts} job logs${timeouts[0] ? `; first: ${timeouts[0]}` : ""}`],
    ["writer wait p99 < 2 s", (pct(waitsMs, 99) ?? 0) < 2000 && (pct(markWaitP99, 99) ?? 0) < 2000, `sampled p99 ${fmt(pct(waitsMs, 99))}; runner's p99 of p99 ${fmt(pct(markWaitP99, 99))}`],
    ["writer wait <= 2 s", Math.max(0, ...waitsMs, ...markWaitMax) <= 2000, `longest sampled wait ${fmt(Math.max(0, ...waitsMs))}; runner's own max ${fmt(Math.max(0, ...markWaitMax))}`],
    [`connections <= fixed + W(P+1) (${fixed} + ${W * (P + 1)}) and flat in tasks`, peakConn <= fixed + W * (P + 1) && slope < 0.5, `peak ${peakConn} of ${MAX_CONNECTIONS}; ${slope.toFixed(2)} connections per running job`],
    [`no waiting run holds a running job > ${sc(120_000) / 1000} s`, longestHeld <= sc(120_000), `longest ${fmt(longestHeld)}`],
    [`tasks running >= 0.9 x min(slots, open) (under for <= ${sc(5 * 60_000) / 1000} s after the ramp)`, longestUnder <= sc(5 * 60_000), `longest under ${fmt(longestUnder)}`],
    ["no leased call failed 'runner stopped'", stoppedCalls === 0, `${stoppedCalls}`],
    ["runner event-loop delay p99 <= 500 ms", Math.max(0, ...runnerLagP99) <= 500 && runnerStalls.length === 0, `worst p99 ${fmt(Math.max(0, ...runnerLagP99))} over ${runnerLagP99.length} marks, max ${fmt(Math.max(0, ...runnerLagMax))}; ${runnerStalls.length} stalls over 1 s logged${runnerStalls.length ? ` (longest ${Math.max(...runnerStalls.map((x) => x.s))} s during ${runnerStalls.sort((x, y) => y.s - x.s)[0]!.during})` : ""}`],
    ["no runner lost its lease", leaseLost.length === 0, `${leaseLost.length}${leaseLost[0] ? `; first: ${leaseLost[0]}` : ""}`],
    ["no runner or periodic process crashed or failed to start again", crashes.length === 0,
      `${crashes.length}${crashes[0] ? `; first: ${respawnText(crashes[0])}` : ""}`],
    ...(cfg.faults ? [["every scheduled fault started, ended and found its target", faultProblems.length === 0,
      `${scheduled.length} scheduled, ${scheduled.filter((f) => f.endedAt !== null).length} ended; ${faultProblems.length} problems${faultProblems.length ? `: ${faultProblems.slice(0, 3).join(" | ")}` : ""}${notDue.length ? `; not started, as every task had ended first: ${notDue.join(", ")}` : ""}`] as [string, boolean, string]] : []),
    // Both sides at most 1% failed: rows not done (the host's view), and calls the harness saw fail, which also counts calls
    // that never became a row (the dashboard refused them, or the relay timed out).
    ...(cfg.toolsPerMin > 0 ? [["workspace tool calls answered (>= 99% of rows done, <= 1% of the harness's calls failed)",
      toolsAll > 0 && toolsDone >= 0.99 * toolsAll && ledger.tools > 0 && ledger.toolErrors <= 0.01 * ledger.tools,
      `${toolsDone} of ${toolsAll} rows done (${pctOf(toolsAll - toolsDone, toolsAll)} not); harness made ${ledger.tools}, ${ledger.toolErrors} failed (${pctOf(ledger.toolErrors, ledger.tools)})`] as [string, boolean, string]] : []),
    // Under job workers the runner starts no pool: its workers' lag and restarts read nothing, the job workers' are checked below.
    ...(!cfg.jobWorkers && ((cfg.pool && cfg.pool !== "none") || cfg.toolHost === "pool") ? [
      ["pool worker event-loop delay p99 <= 500 ms", workerLagMs <= 500, `worst ${fmt(workerLagMs)}; ${workerStalls.length} stalls over 1 s logged${workerStalls.length ? ` (longest ${fmt(Math.max(...workerStalls))})` : ""}`] as [string, boolean, string],
      ["no pool worker restarted", workerRestarts.length === 0, `${workerRestarts.length}${workerRestarts[0] ? `; first: ${workerRestarts[0]}` : ""}`] as [string, boolean, string],
    ] : []),
    ...(cfg.jobWorkers ? [
      ["job workers: both faults ran to the end and every worker is alive after them",
        workerFaultErrors.length === 0 && watchError === null && workerExits.length === 0 && aliveWorkers === cfg.jobWorkers
          && (!cfg.faults || (workerKills === 1 && workerTerms === cfg.jobWorkers && lostJobs.length > 0)),
        `${workerKills} SIGKILL and ${workerTerms} SIGTERM stops (${cfg.faults ? `1 and ${cfg.jobWorkers}` : "none"} expected); ${lostJobs.length} jobs tracked; ${aliveWorkers} of ${cfg.jobWorkers} workers alive; ${workerExits.length} exited on their own; ${workerFaultErrors.length} fault errors${workerProblems[0] ? `; first: ${workerProblems[0]}` : ""}`],
      ["job worker event-loop delay p99 <= 500 ms", jobWorkerLagMs <= 500 && jobWorkerStalls.length === 0, `worst ${fmt(jobWorkerLagMs)}; ${jobWorkerStalls.length} stalls over 1 s logged${jobWorkerStalls.length ? ` (longest ${fmt(Math.max(...jobWorkerStalls))})` : ""}`],
      // A worker SIGKILL's takeover settles the running calls that are not shell commands with a call number as failed: those are
      // counted apart and allowed only once a worker was killed.
      ["every model call and workspace tool call done (but those a SIGKILL's takeover failed)",
        notDoneCalls.length === 0 && ledger.answered === ledger.started && ledger.toolErrors <= allowedTakeoverErrors && toolsAll - toolsDone <= allowedTakeoverRows,
        `calls not done: ${n(notDoneCalls as never) || "none"}; harness started ${ledger.started}, answered ${ledger.answered}, ${ledger.toolErrors} of ${ledger.tools} tool calls failed (${takeoverErrors} by a takeover, ${allowedTakeoverErrors} allowed); ${toolsAll - toolsDone} of ${toolsAll} tool call rows not done (${takeoverRows} by a takeover, ${allowedTakeoverRows} allowed)`],
      ["no task run with a fault or an infra end", runFaultCount === 0, `${runFaultCount}${runFaults.length ? `: ${runFaults.slice(0, 3).map((r) => `${Number(r.n)}x ${r.error || "-"}`).join(" | ")}` : ""}`],
      ["no job failed 'runner stopped', at the crash limit or with an infra error", failedJobs.length === 0, `${failedJobs.length}${failedJobs.length ? `: ${failedJobs.slice(0, 3).map((r) => `job ${Number(r.id)} (${r.step}) ${(r.error ?? "").slice(0, 90)}`).join(" | ")}` : ""}`],
      ["every stopping worker exited 0 in time and gave its jobs back", stopFailures.length === 0 && ungiven.length === 0,
        `${stopFailures.length} stops not clean${stopFailures[0] ? ` (first: ${stopFailures[0].target} ${stopFailures[0].stopFailed})` : ""}; ${ungiven.length} jobs still running in a stopped worker's name after its exit`],
      [`every job whose lease a worker fault took claimed again within JOB_HOLD_MS + a worker poll + a worker pass + 500 ms (${fmt(GAP_MAX_MS)})`, gaps.every((g) => g.claimed && g.ms <= GAP_MAX_MS),
        `${gaps.length} jobs over ${workerFaults.length} worker stops, longest ${fmt(longestGap)}; ${gaps.filter((g) => !g.claimed).length} not claimed again; ${lostJobs.length - gaps.length} parked or ended at their worker's stop`],
      ["no task run taken over by another job (job_ends)", runsTakenOver === 0, `${runsTakenOver}`],
    ] as [string, boolean, string][] : []),
    // The runner's scale mark measures the jobs the runner runs: under job workers it runs none, so there is nothing to check.
    ...(cfg.jobWorkers ? [] : [["RSS per running task <= 30 MB", Math.max(0, ...rssPerTask) <= 30, `max ${Math.round(Math.max(0, ...rssPerTask))} MB over ${rssPerTask.length} marks`] as [string, boolean, string]]),
    ["every review asked", refused === 0, `${refused} of ${items.length} refused`],
    ["every task ended", (final.find((r) => r.state === "queued" || r.state === "running") === undefined), n(final as never)],
  ];

  console.log(`\nScale load test (${smoke ? "smoke" : "full"}), ${Math.round((Date.now() - t0) / 1000)} s wall, time scale ${S}; database latency ${cfg.dbLatencyMs > 0 ? `${cfg.dbLatencyMs} ms per round trip` : "none"}; logs in ${dir}`);
  console.log(`  writer waits (server, longest waiter per 1 s sample): p50 ${fmt(pct(waitsMs, 50))}, p99 ${fmt(pct(waitsMs, 99))}, max ${fmt(Math.max(0, ...waitsMs))}`);
  console.log(`  writer waits (runner process, scale marks): p50 ${fmt(pct(markWaitP50, 50))}, p99 of p99 ${fmt(pct(markWaitP99, 99))}, max ${fmt(Math.max(0, ...markWaitMax))}`);
  console.log(`  write transactions (runner process, scale marks, every kind but row and named writes): ${txWrites}; wait p50 ${fmt(pct(txOf((t) => t.waitP50), 50))}, p99 of p99 ${fmt(pct(txOf((t) => t.waitP99), 99))}; hold p50 ${fmt(pct(txOf((t) => t.holdP50), 50))}, p99 of p99 ${fmt(pct(txOf((t) => t.holdP99), 99))}; serializable tries run again ${serialRetries} (${(serialRetries / Math.max(1, (Date.now() - t0) / 60_000)).toFixed(1)} per minute), gave up ${serialFailures}, run again to take joined domains first ${rejoins} (${itemRejoins} of one item, workspace, call or job); logged by all processes: tries run again at least ${ranAgain} (${(ranAgain / Math.max(1, (Date.now() - t0) / 60_000)).toFixed(1)} per minute), give-ups ${gaveUp}`);
  console.log(`  waiters peak ${Math.max(0, ...samples.map((s) => s.waiters))}; connections peak ${peakConn} (${Object.entries(appPeak).sort((x, y) => y[1] - x[1]).map(([k, v]) => `${k} ${v}`).join(", ")})`);
  console.log(`  tasks ${n(final as never)}; run ends ${n(runEnds as never)}; parked jobs peak ${Math.max(0, ...samples.map((s) => s.parked))}; task jobs in flight peak ${Math.max(0, ...samples.map((s) => s.inFlight))}, running peak ${Math.max(0, ...samples.map((s) => s.taskJobs))}; job processes peak ${Math.max(0, ...samples.map((s) => s.runningJobs))}`);
  if (runErrors.length) console.log(`  infra run ends: ${runErrors.map((r) => `${Number(r.n)}x ${r.error}`).join(" | ")}`);
  console.log(`  calls ${n(calls as never)}; harness started ${ledger.started}, answered ${ledger.answered}; failed: ${failedCalls.map((r) => `${Number(r.n)}x ${r.error || "(no error)"}`).join(" | ") || "none"}`);
  console.log(`  workspace tool calls ${n(toolCalls as never)}${toolFailed.length ? `; not done: ${toolFailed.map((r) => `${Number(r.n)}x ${r.error || "-"}`).join(" | ")}` : ""}; runner event-loop delay p99 ${fmt(pct(runnerLagP99, 50))} median, ${fmt(Math.max(0, ...runnerLagP99))} worst`);
  if (ledger.toolErrorKinds.size) console.log(`  tool calls the harness saw fail: ${[...ledger.toolErrorKinds].sort((x, y) => y[1] - x[1]).map(([k, v]) => `${v}x ${k}`).join(" | ")}`);
  if (cfg.toolHost === "pool") console.log(`  workspaces taken per worker: ${hosted.join(", ") || "none"}; workers started because every worker lagged: ${lagSpawns}`);
  if (cfg.jobWorkers) console.log(`  job workers: ${cfg.jobWorkers} started, ${jobWorkerGen} in all; beating peak ${Math.max(0, ...samples.map((s) => s.jobWorkers))}; event-loop delay p99 worst ${fmt(Math.max(0, ...samples.map((s) => s.workerLag)))}; memory peak ${Math.max(0, ...samples.map((s) => s.workerRss))} MB; longest from lease loss to claim ${fmt(longestGap)} over ${gaps.length} jobs`);
  console.log(`  idle while work waits (scale marks): ${idleOf.filter((x) => x.peak > 0).map((x) => `${x.k} peak ${x.peak} waiting, longest ${fmt(x.longest)}${x.rules.length ? ` (${x.rules.join("; ")})` : ""}`).join(" | ") || "none"}; held idle peak: ${heldPeak.join(", ") || "none"}${lastIdle ? `; last reading: ${idleText(lastIdle)}` : ""}`);
  if (cfg.jobWorkers) console.log(`  RSS per running task: not measured (the runner runs no job; the job workers' memory peak is above); pods created ${cluster.counts().podCreates}, execs ${cluster.counts().execs}`);
  else console.log(`  RSS per running task: p50 ${Math.round(pct(rssPerTask, 50) ?? 0)} MB, max ${Math.round(Math.max(0, ...rssPerTask))} MB; pods created ${cluster.counts().podCreates}, execs ${cluster.counts().execs}`);
  console.log(`  faults: ${faults.join("; ") || "none"}`);
  console.log(`  runner and periodic respawns: ${respawns.map(respawnText).join("; ") || "none"}`);
  console.log("  tasks running over time:");
  for (const l of util) console.log(`    ${l}`);
  console.log("");
  for (const [name, ok, detail] of checks) console.log(`  ${ok ? "pass" : "FAIL"}  ${name}: ${detail}`);
  writeFileSync(join(dir, "samples.json"), JSON.stringify({ cfg, samples, marks: markList, faults, scheduledFaults: scheduled.map(({ done: _, ...f }) => f), respawns, workerFaults, leaseGaps: gaps, checks }, null, 1));
  note("stopping processes and Postgres");
  return checks.every(([, ok]) => ok) ? 0 : 1;
}
