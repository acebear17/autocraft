// Step pod memory per repository: automatic from measured builds, an OOM kill raises it up to the environment's cap, and
// the step pod carries it, the build priority class and, when the run was placed, the node. A step's CPU request follows the
// cores its measured runs used, between the environment's request and limit. The warm target follows the published version's
// size and whether the nodes reflink.
import assert from "node:assert/strict";
import { test } from "node:test";
import { connectDb } from "./helpers/raw-db.ts";
import { putRepos } from "./helpers/repos.ts";
import { BUILD_CLASSES, groupsOf, parseSettings, planCpu, preferWorkers, quantity, shrunkCpu, stepContainer, stepCpu, stepCpuOf, stepMemory, stepPod, taskLimits, taskRequest, widestRun, type Prepared } from "../src/build/pods.ts";
import { createEnv } from "../src/build/envs.ts";
import { raiseAfterOom, repoMemory, repoSizing, repoWarmTarget, setWarmTarget } from "../src/build/sizing.ts";
import { warmKeyOf } from "../src/build/tasks.ts";
import { recordWarmBytes } from "../src/build/warm-queue.ts";
import { saveWarmReflink } from "../src/data/build/index.ts";
import { cpuHistory } from "../src/data/build/sizes.ts";
import type { TaskStep } from "../web/src/api/types.ts";

test("OOM kills raise a repo's step memory up to maxPodMemory; its step pod runs with it on the placed node", async () => {
  const db = await connectDb(":memory:");
  await putRepos(db, { name: "app" });
  const s = parseSettings({ maxPodMemory: "16Gi", toolchainImages: { "rust-stable": "rust-stable:test" } });
  const start = await repoMemory(db, "app", s);
  const first = await raiseAfterOom(db, "app", s);
  assert.ok(first.raised && first.memory.limitBytes > start.limitBytes && first.memory.requestBytes > start.requestBytes);
  let last = first;
  for (let i = 0; i < 5 && last.raised; i++) last = await raiseAfterOom(db, "app", s);
  assert.equal(last.raised, false, "raises stop at the cap");
  assert.ok(last.memory.limitBytes <= quantity(s.maxPodMemory) && last.memory.requestBytes <= last.memory.limitBytes);
  assert.deepEqual(await repoMemory(db, "app", s), last.memory);

  const plan: TaskStep[] = [{ name: "build", cmd: ["cargo", "build"], network: "none", timeoutSec: 600 }];
  const prepared: Prepared = { env: {}, mounts: [], packages: [], checkouts: [] };
  const ctx = { s, envId: "pods", taskId: 1, stage: 2, name: "p", pvc: "v", deadlineSec: 600, memory: last.memory, node: "node-a" };
  const pod = stepPod(ctx, "rust-stable:test", "autocraft:test", plan, groupsOf(plan)[0]!, prepared, false, "app") as { spec: Record<string, any> };
  assert.equal(pod.spec.priorityClassName, BUILD_CLASSES.continue);
  assert.deepEqual(pod.spec.affinity.nodeAffinity.requiredDuringSchedulingIgnoredDuringExecution.nodeSelectorTerms[0].matchExpressions[0].values, ["node-a"]);
  const step = pod.spec.containers[0];
  assert.equal(quantity(step.resources.limits.memory), last.memory.limitBytes);
  assert.ok(taskRequest(s, last.memory).memBytes >= quantity(step.resources.requests.memory), "the reservation covers the step pod");
  const unplaced = stepPod({ ...ctx, node: null }, "rust-stable:test", "autocraft:test", plan, groupsOf(plan)[0]!, prepared, false, "app") as { spec: Record<string, any> };
  assert.deepEqual(unplaced.spec.affinity, preferWorkers(), "an unplaced step pod is pinned to no node and only prefers workers");
  await db.close();
});

test("step memory follows measured builds; an OOM kill raises it for the next build and the raise is kept", async () => {
  const db = await connectDb(":memory:");
  await putRepos(db, { name: "app" });
  const s = parseSettings({ memoryRequest: "8Gi", memoryLimit: "16Gi", maxPodMemory: "64Gi", toolchainImages: { "rust-stable": "rust-stable:test" } });
  await createEnv(db, { id: "pods", label: "Pods", kind: "kubernetes", slots: 1, settings: s }, "op");
  const at = new Date().toISOString();
  await db.run(db.k.insertInto("main_ci").values({ repo: "app", head_sha: "a".repeat(40), branch: "main", state: "green", failing: "[]", checks: "[]", committed_at: at, headline: null, first_seen_at: at, state_changed_at: at, updated_at: at }));
  const build = async (peak: number) => await db.run(db.k.insertInto("build_tasks").values({
    step: "nightly", repo: "app", head_sha: "a".repeat(40), requires: "{}", plan: JSON.stringify([{ name: "build", cmd: ["cargo", "build"], network: "none", timeoutSec: 600 }]), state: "done", env_id: "pods",
    queued_at: new Date().toISOString(), ended_at: new Date().toISOString(), results: JSON.stringify([{ step: "build", exitCode: 0, durationMs: 5, timedOut: false, peakMemBytes: peak }]),
  }));
  for (const peak of [1.5e9, 2e9, 2.5e9]) await build(peak);
  const auto = await repoMemory(db, "app", s);
  assert.equal((await repoSizing(db, "app")).memorySource, "history");
  assert.ok(auto.limitBytes < quantity(s.memoryLimit) && auto.limitBytes > 2.5e9 && auto.requestBytes >= 1.5e9, "sized from the builds, below the environment's");
  const r = await raiseAfterOom(db, "app", s);
  assert.ok(r.raised);
  const next = await repoMemory(db, "app", s);
  assert.ok(next.limitBytes > auto.limitBytes && next.requestBytes > auto.requestBytes, "the next build gets more");
  assert.equal((await repoSizing(db, "app")).memorySource, "oom", "the raise is kept as a floor under the history size");
  await db.close();
});

test("the warm target is chosen from the published version's size; an operator's choice overrides it", async () => {
  const db = await connectDb(":memory:");
  await putRepos(db, { name: "app" });
  await recordWarmBytes(db, warmKeyOf("small"), 6.4e9);
  await recordWarmBytes(db, warmKeyOf("large"), 27e9);
  assert.equal(await repoWarmTarget(db, "small"), "tmpfs");
  assert.equal(await repoWarmTarget(db, "large"), "pvc", "a large version goes on the volume");
  assert.equal(await repoWarmTarget(db, "new"), "none", "nothing to start from before a publish");
  await saveWarmReflink(db, "node-a", true);
  assert.equal(await repoWarmTarget(db, "small"), "pvc", "where the nodes reflink, a small version goes on the volume too");
  await saveWarmReflink(db, "node-b", false);
  assert.equal(await repoWarmTarget(db, "small"), "tmpfs", "a node that cannot reflink keeps small versions in memory");
  await setWarmTarget(db, "large", "none", "op");
  assert.equal(await repoWarmTarget(db, "large"), "none");
  await setWarmTarget(db, "large", "auto", "op");
  assert.equal(await repoWarmTarget(db, "large"), "pvc");
  assert.equal((await db.all(db.k.selectFrom("build_sizes").select("repo"))).length, 0, "an automatic repo keeps no row");
  await db.close();
});

test("a step's CPU request is the median of the cores its measured runs used, between the environment's request and limit", async () => {
  const db = await connectDb(":memory:");
  await putRepos(db, { name: "app" });
  const s = parseSettings({ cpuRequest: "4", cpuLimit: "16", toolchainImages: { "rust-stable": "rust-stable:test" } });
  await createEnv(db, { id: "pods", label: "Pods", kind: "kubernetes", slots: 1, settings: s }, "op");
  const at = new Date().toISOString();
  await db.run(db.k.insertInto("main_ci").values({ repo: "app", head_sha: "a".repeat(40), branch: "main", state: "green", failing: "[]", checks: "[]", committed_at: at, headline: null, first_seen_at: at, state_changed_at: at, updated_at: at }));
  const plan: TaskStep[] = ["fetch", "build", "lint"].map((name) => ({ name, cmd: ["true"], network: "none", timeoutSec: 600 }));
  const build = async (cores: Record<string, number>) => await db.run(db.k.insertInto("build_tasks").values({
    step: "nightly", repo: "app", head_sha: "a".repeat(40), requires: "{}", plan: JSON.stringify(plan), state: "done", env_id: "pods", queued_at: at, ended_at: at,
    results: JSON.stringify(Object.entries(cores).map(([step, c]) => ({ step, exitCode: 0, durationMs: 600_000, timedOut: false, cpuMs: c * 600_000 }))),
  }));
  for (const c of [10, 12, 14]) await build({ fetch: 0.5, build: c, lint: 30 });
  const cpu = (await repoSizing(db, "app")).cpu;
  const floor = quantity(s.cpuRequest) * 1000, cap = quantity(s.cpuLimit) * 1000;
  assert.ok(stepCpu(s, cpu, "build") > 10_000 && stepCpu(s, cpu, "build") < 14_000, "the median run");
  assert.equal(stepCpu(s, cpu, "fetch"), floor, "a light step keeps the environment's request");
  assert.equal(stepCpu(s, cpu, "lint"), cap, "at most the limit");
  assert.equal(stepCpu(s, cpu, "new step"), floor, "a step without history gets the environment's request");

  const prepared: Prepared = { env: {}, mounts: [], packages: [], checkouts: [] };
  const pod = stepPod({ s, envId: "pods", taskId: 1, stage: 2, name: "p", pvc: "v", deadlineSec: 600, cpu, node: "node-a" }, "rust-stable:test", "autocraft:test", plan, groupsOf(plan)[0]!, prepared, false, "app") as { spec: Record<string, any> };
  const steps = [...pod.spec.initContainers, ...pod.spec.containers].filter((c: { name: string }) => c.name.startsWith("step-"));
  assert.deepEqual(steps.map((c: { resources: { requests: { cpu: string } } }) => Math.round(quantity(c.resources.requests.cpu) * 1000)), plan.map((p) => stepCpu(s, cpu, p.name)));
  for (const c of steps as { resources: { requests: { cpu: string }; limits: { cpu: string } }; env: { name: string; value: string }[] }[]) {
    const req = quantity(c.resources.requests.cpu), lim = quantity(c.resources.limits.cpu);
    assert.ok(lim >= req && lim <= 2 * req && lim <= quantity(s.cpuLimit), `the limit is within the request and twice it, at most the environment's (${req}/${lim})`);
    const env = Object.fromEntries(c.env.map((e) => [e.name, e.value]));
    for (const k of ["CARGO_BUILD_JOBS", "RUST_TEST_THREADS"]) assert.equal(Number(env[k]), Math.ceil(req), `${k} follows the request`);
  }
  assert.ok(quantity(steps[0].resources.limits.cpu) < quantity(s.cpuLimit), "a light step does not get the environment's whole limit");
  const pinned = stepPod({ s, envId: "pods", taskId: 1, stage: 2, name: "p", pvc: "v", deadlineSec: 600, cpu, node: "node-a" }, "rust-stable:test", "autocraft:test", plan, groupsOf(plan)[0]!, { ...prepared, env: { RUST_TEST_THREADS: "1" } }, false, "app") as { spec: Record<string, any> };
  const pinnedEnv = Object.fromEntries([...pinned.spec.initContainers, ...pinned.spec.containers].find((c: { name: string }) => c.name === stepContainer(1)).env.map((e: { name: string; value: string }) => [e.name, e.value]));
  assert.equal(pinnedEnv.RUST_TEST_THREADS, "1", "the repository's own value wins");
  assert.equal(Number(pinnedEnv.CARGO_BUILD_JOBS), Math.ceil(stepCpu(s, cpu, "build") / 1000), "what it does not set still follows the request");
  assert.equal(taskRequest(s, null, 0, false, planCpu(s, cpu, plan)).cpuM, cap, "the run reserves its largest step's request");
  await db.close();
});

test("a run held to its job count asks for more next time; one that does not use its jobs settles near its use", () => {
  const run = (step: string, cores: number, jobs: number) => ({ step, exitCode: 0, durationMs: 600_000, timedOut: false, cpuMs: cores * 600_000, jobs });
  const rows = [0, 1, 2].map(() => ({ results: JSON.stringify([run("build", 3.9, 4), run("clippy", 1.5, 4)]) }));
  const { cpu } = cpuHistory(rows);
  assert.ok(cpu.build! > 4000, `a saturated step grows past its job count (${cpu.build})`);
  assert.ok(cpu.clippy! < 2000, `an unsaturated step keeps its measured cores (${cpu.clippy})`);
});

test("a Node test step is sized from its CPU-seconds for the target time, not from the cores its throttled runs used, up to testCpuMax, and no pinned-stage shrink cuts it", async () => {
  const db = await connectDb(":memory:");
  await putRepos(db, { name: "app" });
  const s = parseSettings({ cpuRequest: "3", cpuLimit: "32", testTargetSec: 120, testCpuMax: 32, toolchainImages: { "node-24": "node-24:test" } });
  await createEnv(db, { id: "pods", label: "Pods", kind: "kubernetes", slots: 1, settings: s }, "op");
  const at = new Date().toISOString();
  await db.run(db.k.insertInto("main_ci").values({ repo: "app", head_sha: "a".repeat(40), branch: "main", state: "green", failing: "[]", checks: "[]", committed_at: at, headline: null, first_seen_at: at, state_changed_at: at, updated_at: at }));
  const plan: TaskStep[] = [
    { name: "fetch deps", cmd: ["true"], network: "fetch", timeoutSec: 600 },
    { name: "lint", cmd: ["true"], network: "none", timeoutSec: 3600 },
    ...["test", "test:pg:ci"].map((name): TaskStep => ({ name, cmd: ["true"], network: "none", timeoutSec: 3600, cpuFromRequest: true })),
  ];
  const [, , testStep, pgStep] = plan as [TaskStep, TaskStep, TaskStep, TaskStep];
  // A test run held to 2 cores for 750 s: 1,500 CPU-seconds.
  const runs = [{ step: "fetch deps", cores: 20, ms: 60_000 }, { step: "lint", cores: 20, ms: 60_000 }, { step: "test", cores: 2, ms: 750_000 }];
  for (let i = 0; i < 3; i++) await db.run(db.k.insertInto("build_tasks").values({
    step: "nightly", repo: "app", head_sha: "a".repeat(40), requires: "{}", plan: JSON.stringify(plan), state: "done", env_id: "pods", queued_at: at, ended_at: at,
    results: JSON.stringify(runs.map((r) => ({ step: r.step, exitCode: 0, durationMs: r.ms, timedOut: false, cpuMs: r.cores * r.ms }))),
  }));
  const sizing = await repoSizing(db, "app");
  const cpu = stepCpuOf(s, sizing, plan);
  const test = stepCpu(s, cpu, testStep);
  assert.ok(test > stepCpu(s, sizing.cpu, "test"), "more than the cores of the throttled runs");
  const unmarked = plan.map(({ cpuFromRequest: _, ...x }) => x);
  assert.equal(stepCpu(s, stepCpuOf(s, sizing, unmarked), unmarked[2]!), stepCpu(s, sizing.cpu, "test"), "an unmarked (cargo) test step keeps its cores");
  assert.ok((test / 1000) * s.testTargetSec >= 1500, "enough cores to finish within the target");
  assert.equal(stepCpu(s, cpu, "lint"), stepCpu(s, sizing.cpu, "lint"), "other steps keep their cores");
  assert.ok(stepCpu(s, cpu, pgStep) > quantity(s.cpuRequest) * 1000, "a test step without history gets more than the environment's request");

  const lint = stepCpu(s, cpu, "lint");
  assert.ok(lint > test);
  const shrunk = shrunkCpu(s, cpu, plan, 1, lint);
  assert.ok(shrunk !== null && shrunk < lint && shrunk >= stepCpu(s, cpu, pgStep) && shrunk >= test, "smaller, but not below what the test steps request");
  assert.equal(shrunkCpu(s, cpu, plan, 1, Math.max(test, stepCpu(s, cpu, pgStep))), null, "a pod at its test steps' size is not shrunk");
  assert.ok(shrunkCpu(s, cpu, plan.slice(0, 2), 1, lint)! < shrunk!, "a stage without test steps is halved");

  // The fetch stage's shrink lowers the reservation, which caps the later stages: their test steps keep their size.
  const fetchCap = shrunkCpu(s, cpu, plan, 0, stepCpu(s, cpu, "fetch deps"));
  assert.ok(fetchCap !== null && fetchCap < stepCpu(s, cpu, "fetch deps"));
  const prepared: Prepared = { env: {}, mounts: [], packages: [], checkouts: [] };
  const pod = stepPod({ s, envId: "pods", taskId: 1, stage: 3, name: "p", pvc: "v", deadlineSec: 600, cpu, node: "node-a", cpuCap: fetchCap }, "node-24:test", "autocraft:test", plan, groupsOf(plan)[1]!, prepared, false, "app") as { spec: Record<string, any> };
  const testContainer = [...pod.spec.initContainers, ...pod.spec.containers].find((c: { name: string }) => c.name === stepContainer(2));
  assert.equal(Math.round(quantity(testContainer.resources.requests.cpu) * 1000), test, "the test stage after a fetch-stage shrink keeps its size");

  // A test step beside a Postgres sidecar keeps its size too: the shrunk reservation counts the sidecar within it.
  const withPg = parseSettings({ postgresImage: "postgres:18@sha256:" + "0".repeat(64) }, s);
  const pgPlan = plan.map((x) => (x === pgStep ? { ...x, postgres: true } : x));
  const pgShrunk = shrunkCpu(withPg, cpu, pgPlan, 1, lint);
  assert.ok(pgShrunk !== null && pgShrunk < lint);
  const pgPod = stepPod({ s: withPg, envId: "pods", taskId: 1, stage: 3, name: "p", pvc: "v", deadlineSec: 600, cpu, node: "node-a", cpuCap: pgShrunk }, "node-24:test", "autocraft:test", pgPlan, groupsOf(pgPlan)[1]!, prepared, false, "app") as { spec: Record<string, any> };
  const requestM = (name: string) => Math.round(quantity([...pgPod.spec.initContainers, ...pgPod.spec.containers].find((c: { name: string }) => c.name === name).resources.requests.cpu) * 1000);
  assert.equal(requestM(stepContainer(3)), stepCpu(withPg, cpu, pgStep), "the step beside the sidecar keeps its size");
  assert.ok(requestM(stepContainer(3)) + requestM("postgres") <= pgShrunk, "within the reservation, sidecar and all");

  // testCpuMax caps the test steps' request, and the shrink keeps the capped size.
  const capped = parseSettings({ testCpuMax: 4 }, s);
  const cpuCapped = stepCpuOf(capped, sizing, plan);
  const small = stepCpu(capped, cpuCapped, testStep);
  assert.ok(small < test && small <= capped.testCpuMax * 1000 && small >= quantity(capped.cpuRequest) * 1000, "at most testCpuMax, at least the environment's request");
  assert.ok(stepCpu(capped, cpuCapped, pgStep) <= capped.testCpuMax * 1000, "also without history");
  const from = small * 1.5;
  const shrunkCapped = shrunkCpu(capped, cpuCapped, plan, 1, from);
  assert.ok(shrunkCapped !== null && shrunkCapped < from && shrunkCapped >= small && shrunkCapped > from / 2, "smaller, held at the capped test size rather than half");
  assert.equal(shrunkCpu(capped, cpuCapped, plan, 1, small), null, "a pod at the capped test size is not shrunk");
  assert.throws(() => parseSettings({ testCpuMax: 64 }, s), /testCpuMax/);
  await db.close();
});

test("a parallel run reserves the sum of its steps, and a reservation short of it splits among them", () => {
  const s = parseSettings({ cpuRequest: "2", cpuLimit: "16", memoryRequest: "4Gi", memoryLimit: "8Gi", toolchainImages: { "node-24": "node-24:test" } });
  const cpu = { check: 3000, lint: 6000 };
  const offline = (name: string, more: Partial<TaskStep> = {}): TaskStep => ({ name, cmd: ["true"], network: "none", timeoutSec: 600, parallel: "ci", ...more });
  const plan: TaskStep[] = [{ name: "fetch deps", cmd: ["true"], network: "fetch", timeoutSec: 600 }, offline("check"), offline("lint"), offline("test", { cpuFromRequest: true })];
  const plain = plan.map(({ parallel: _, ...x }) => x);
  const run = plan.slice(1);
  const sum = run.reduce((n, x) => n + stepCpu(s, cpu, x), 0);
  assert.ok(planCpu(s, cpu, plan) >= sum && planCpu(s, cpu, plan) > planCpu(s, cpu, plain), "the run's CPU adds up");
  const wide = widestRun(s, cpu, plan);
  const together = taskRequest(s, null, 0, false, planCpu(s, cpu, plan), wide.steps);
  const apart = taskRequest(s, null, 0, false, planCpu(s, cpu, plain), widestRun(s, cpu, plain).steps);
  assert.ok(together.cpuM >= sum && together.memBytes >= run.length * quantity(stepMemory(s, null).request), "the reservation covers every step of the run at once");
  assert.ok(together.cpuM > apart.cpuM && together.memBytes > apart.memBytes);
  const lim = taskLimits(s, null, 0, false, wide), limApart = taskLimits(s, null, 0, false);
  assert.ok(lim.memBytes > limApart.memBytes && lim.ephRequest > limApart.ephRequest, "and so do the quota's limits");

  const prepared: Prepared = { env: {}, mounts: [], packages: [], checkouts: [] };
  const ctx = { s, envId: "pods", taskId: 1, stage: 3, name: "p", pvc: "v", deadlineSec: 600, cpu, node: "node-a" };
  const requests = (cpuCap?: number) => {
    const pod = stepPod({ ...ctx, ...(cpuCap ? { cpuCap } : {}) }, "node-24:test", "autocraft:test", plan, groupsOf(plan)[1]!, prepared, false, "app") as { spec: Record<string, any> };
    return (pod.spec.containers as { resources: { requests: { cpu: string } } }[]).map((c) => Math.round(quantity(c.resources.requests.cpu) * 1000));
  };
  assert.deepEqual(requests(together.cpuM), run.map((x) => stepCpu(s, cpu, x)), "with the run's reservation each step gets its own request");
  const shrunk = shrunkCpu(s, cpu, plan, 1, together.cpuM)!;
  const after = requests(shrunk);
  assert.ok(shrunk < together.cpuM && after.reduce((n, m) => n + m, 0) <= shrunk, "a shrink makes the run smaller");
  assert.ok(after[2] === stepCpu(s, cpu, run[2]!) && after[0]! < stepCpu(s, cpu, run[0]!), "its test step keeps its size; the others share the rest");
  assert.equal(shrunkCpu(s, cpu, plan, 1, after.reduce((n, m) => n + m, 0), shrunk), null, "and it is not shrunk below that again");
  const short = requests(Math.floor(sum / 2));
  assert.ok(short.reduce((n, m) => n + m, 0) <= sum / 2 && short.every((m, i) => m > 0 && m < stepCpu(s, cpu, run[i]!)), "a short reservation is shared, each step getting less");
});
