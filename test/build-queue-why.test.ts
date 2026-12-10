// Why queued build tasks wait (src/sched/build-queue-why.ts, the build-queue health check) and the claim's refusals
// (src/build/choose.ts claimRefusal): each kind of wait is told apart from the others, and the reasons name repos for staff only.
import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import { claimable, claimRefusal, refusalText } from "../src/build/choose.ts";
import { computeChecks, queueWhyText } from "../src/health-checks.ts";
import { queueWhy, sortQueued } from "../src/sched/build-queue-why.ts";
import { noBuildEnv, takesBuilds } from "../src/sched/wait-read.ts";
import { WARM_STEP, type ClaimInputs, type EnvRecord, type TaskRecord } from "../src/data/build/index.ts";
import type { Config } from "../src/data/control/index.ts";
import { world, type World } from "./world-db.ts";

let current: World | null = null;
afterEach(() => current?.close());

const M = 60_000;

const caps = { os: "linux", arch: "x86_64", cpus: 8, memGb: 32, diskGb: 100, display: false, gpu: false, toolchains: ["rust"] };
const env = (o: Partial<EnvRecord> = {}): EnvRecord => ({
  id: "e", label: "e", kind: "remote", enabled: true, online: true, lastSeenAt: null, slots: 4, running: 0, tasks: [], capabilities: caps, version: null, pausedReason: null,
  confidential: false, keyHash: "", settings: null, health: null, ...o,
} as unknown as EnvRecord);
const task = (id: number, o: Partial<TaskRecord> = {}): TaskRecord => ({
  id, jobId: null, step: "pr-build", repo: "app", number: id, headSha: "h", baseSha: "b", requires: {}, priority: 0, plan: [{ name: "build", cmd: ["make"], network: "fetch", timeoutSec: 60 }],
  state: "queued", queuedAt: new Date(0).toISOString(), hasPatch: false, warmRole: null, ...o,
} as unknown as TaskRecord);
const inputs = (started: string[] = []): Pick<ClaimInputs, "tracked" | "startedRefs" | "batches" | "repinMovers"> => ({
  tracked: new Map([["app", { name: "app", on: false }]]) as unknown as ClaimInputs["tracked"], startedRefs: new Set(started), batches: new Map(), repinMovers: new Map(),
});
const config = (off: string[] = []): Config => ({ repo: () => ({ buildFeature: (f: string) => !off.includes(f) }) }) as unknown as Config;

test("an environment's refusal of a task names the rule that refuses it, and the task is claimable exactly when there is none", () => {
  const cases: [string, EnvRecord, TaskRecord, ReturnType<typeof inputs>, Config, RegExp | null][] = [
    ["takes it", env(), task(1), inputs(["app#1"]), config(), null],
    ["not reported", env({ capabilities: null }), task(1), inputs(["app#1"]), config(), /not reported/],
    ["a toolchain it lacks", env(), task(1, { requires: { toolchains: ["go"] } }), inputs(["app#1"]), config(), /toolchain go/],
    ["switch off", env(), task(1), inputs(["app#1"]), config(["pr-builds"]), /pr-builds build switch is off for app/],
    ["nobody started it", env(), task(1), inputs(), config(), /automatic work is off for app and nobody started app#1/],
    ["confidential takes no PR code", env({ confidential: true }), task(1), inputs(["app#1"]), config(), /confidential/],
  ];
  for (const [name, e, t, i, c, want] of cases) {
    const r = claimRefusal(e, t, i, c);
    assert.equal(claimable(e, t, i, c), r === null, name);
    if (want === null) assert.equal(r, null, name);
    else assert.match(refusalText(r!, t.repo), want, name);
  }
});

test("queued tasks are sorted by why they wait: an ended job first, then no environment, then room, and a full environment is not a lost claim", () => {
  const tasks = [task(1, { jobId: 7 }), task(2), task(3), task(4), task(5)];
  const sorted = sortQueued(tasks, new Map([[7, "failed"]]), new Set([3, 4, 5]), new Map([[2, "app is not tracked"]]), new Set([3]));
  assert.equal(sorted.orphans, 1, "a task of an ended job is not counted under any other cause");
  assert.deepEqual([...sorted.refused], [["app is not tracked", 1]]);
  assert.deepEqual([sorted.claimable, sorted.claimFree], [3, 1], "of the claimable, one has an environment with a free slot");
  const text = queueWhyText({ ...sorted, freeSlots: 2, unread: 6 });
  assert.match(text, /1 belongs to a job that already ended/);
  assert.match(text, /1 no environment takes \(app is not tracked\)/);
  assert.match(text, /1 waits for a claim although 2 build slots are free/);
  assert.match(text, /2 wait for build pod capacity/);
  assert.match(text, /6 past the tasks the claim reads/);
  assert.doesNotMatch(queueWhyText({ ...sorted, claimFree: 0, claimable: 2, freeSlots: 4, unread: 0 }), /claim although/, "no free slot on an environment that takes them: capacity");
});

test("an environment that stopped reporting takes no builds", () => {
  assert.equal(takesBuilds(env()), true);
  assert.equal(takesBuilds(env({ online: false })), false);
  assert.equal(takesBuilds(env({ pausedReason: "disk full" })), false);
});

test("with no environment taking builds, the waiting tasks still split off those whose job ended; the build-queue check names repos for staff and gives viewers the count only", async () => {
  const w = (current = await (await world()).repo());
  const now = Date.now(), ago = (min: number) => new Date(now - min * M).toISOString();
  const run = (sql: string, ...args: (string | number | null)[]) => w.db.prepare(sql).run(...args);
  const job = Number(((await w.db.prepare("INSERT INTO jobs (step, params, requested_by, requested_at, state, started_at, ended_at, acted) VALUES ('lint', '{}', 'core', ?, 'done', ?, ?, 0) RETURNING id").get(ago(60), ago(60), ago(50))) as { id: number | string }).id);
  await run("INSERT INTO build_tasks (step, repo, number, head_sha, base_sha, requires, priority, plan, state, queued_at, job_id) VALUES ('pr-build', 'app', 1, 'h', 'b', '{}', 0, '[]', 'queued', ?, ?)", ago(30), job);
  await run("INSERT INTO build_tasks (step, repo, number, head_sha, base_sha, requires, priority, plan, state, queued_at) VALUES ('pr-build', 'app', 2, 'h', 'b', '{}', 0, '[]', 'queued', ?)", ago(30));
  const why = await queueWhy(w.db, { nowMs: now, olderThan: ago(10), excludePrivate: false, n: 2 });
  assert.equal(why.orphans, 1, "the ended job's task is told apart although no environment reports");
  assert.deepEqual([...why.refused], [[noBuildEnv(), 1]]);

  // An environment that reports but takes a task of an untracked repo only: the reason names the repo, which a viewer must not read.
  await run("INSERT INTO build_envs (id, label, kind, enabled, slots, key_hash, capabilities, last_seen_at, created_at) VALUES ('pods', 'Pods', 'remote', 1, 4, 'k', ?, ?, ?)", JSON.stringify(caps), ago(0), ago(9000));
  await run("INSERT INTO build_tasks (step, repo, number, head_sha, base_sha, requires, priority, plan, state, queued_at) VALUES ('pr-build', 'secret-repo', 9, 'h', 'b', '{}', 0, '[]', 'queued', ?)", ago(30));
  const check = (await computeChecks(w.db, now)).find((c) => c.id === "build-queue")!;
  assert.match(check.text, /secret-repo/, "staff read the reason");
  assert.doesNotMatch(check.brief, /secret-repo|app#/, "a viewer's text names no repo or item");
  assert.match(check.brief, /3 build tasks have waited/);
  const probe = (await computeChecks(w.db, now, true, true)).find((c) => c.id === "build-queue")!;
  assert.doesNotMatch(probe.text, /secret-repo/, "the unauthenticated endpoint reads no text, so no claim");
  const monitor = (await computeChecks(w.db, now, true)).find((c) => c.id === "build-queue")!;
  assert.match(monitor.text, /secret-repo/, "the monitor's read, which sets probe, still gets the sorted causes");
});

test("free build slots count only environments that take the waiting tasks: a free environment that cannot take them is no lost claim", async () => {
  const w = (current = await (await world()).repo());
  const now = Date.now(), ago = (min: number) => new Date(now - min * M).toISOString();
  const run = (sql: string, ...args: (string | number | null)[]) => w.db.prepare(sql).run(...args);
  const env = (id: string, slots: number, toolchains: string[]) =>
    run("INSERT INTO build_envs (id, label, kind, enabled, slots, key_hash, capabilities, last_seen_at, created_at) VALUES (?, ?, 'remote', 1, ?, 'k', ?, ?, ?)", id, id, slots, JSON.stringify({ ...caps, toolchains }), ago(0), ago(9000));
  await env("go", 1, ["go"]);
  await env("plain", 5, []);
  await run("INSERT INTO build_tasks (step, repo, number, head_sha, base_sha, requires, priority, plan, state, queued_at) VALUES ('smoke-test', 'app', NULL, 'h', 'b', ?, 0, '[]', 'queued', ?)", JSON.stringify({ toolchains: ["go"] }), ago(30));
  const free = await queueWhy(w.db, { nowMs: now, olderThan: ago(10), excludePrivate: false, n: 1 });
  assert.deepEqual([free.claimable, free.claimFree, free.freeSlots], [1, 1, 1], "only the environment with the toolchain counts, not the five free slots of the other");
  await run("INSERT INTO build_tasks (step, repo, number, head_sha, base_sha, requires, priority, plan, state, queued_at, env_id, claimed_at, started_at) VALUES ('smoke-test', 'app', NULL, 'h', 'b', '{}', 0, '[]', 'running', ?, 'go', ?, ?)", ago(5), ago(4), ago(4));
  const busy = await queueWhy(w.db, { nowMs: now, olderThan: ago(10), excludePrivate: false, n: 1 });
  assert.deepEqual([busy.claimable, busy.claimFree, busy.freeSlots], [1, 0, 0], "the only environment that takes it is full: capacity, whatever the other has free");
});

test("a warm build waits for the warm producer, not for a build environment: it is capacity or a claim, not a configuration fault", async () => {
  const w = (current = await (await world()).repo());
  const now = Date.now(), ago = (min: number) => new Date(now - min * M).toISOString();
  const run = (sql: string, ...args: (string | number | null)[]) => w.db.prepare(sql).run(...args);
  await run("INSERT INTO build_envs (id, label, kind, enabled, slots, key_hash, capabilities, settings, last_seen_at, created_at) VALUES ('warm', 'Warm', 'kubernetes', 1, 1, 'k', ?, ?, ?, ?)", JSON.stringify(caps), JSON.stringify({ warmWriter: true }), ago(0), ago(9000));
  await run("INSERT INTO build_tasks (step, repo, number, head_sha, base_sha, requires, priority, plan, state, queued_at) VALUES (?, 'app', NULL, 'h', 'b', '{}', 0, '[]', 'queued', ?)", WARM_STEP, ago(30));
  const free = await queueWhy(w.db, { nowMs: now, olderThan: ago(10), excludePrivate: false, n: 1 });
  assert.deepEqual([free.refused.size, free.claimable, free.claimFree, free.freeSlots], [0, 1, 1, 1], "the producer takes it and has a free slot");
  await run("INSERT INTO build_tasks (step, repo, number, head_sha, base_sha, requires, priority, plan, state, queued_at, env_id, claimed_at, started_at) VALUES (?, 'app', NULL, 'h', 'b', '{}', 0, '[]', 'running', ?, 'warm', ?, ?)", WARM_STEP, ago(5), ago(4), ago(4));
  const busy = await queueWhy(w.db, { nowMs: now, olderThan: ago(10), excludePrivate: false, n: 1 });
  assert.deepEqual([busy.refused.size, busy.claimable, busy.claimFree], [0, 1, 0], "its only slot is busy: capacity");
  await run("UPDATE build_envs SET enabled = 0 WHERE id = 'warm'");
  const off = await queueWhy(w.db, { nowMs: now, olderThan: ago(10), excludePrivate: false, n: 1 });
  assert.match([...off.refused.keys()].join(), /no warm producer/, "with no producer enabled the reason says so, not that no build environment reports");
});
