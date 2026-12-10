// Build environments and tasks on fake data: a local sandbox, two remote servers (one paused for disk, one offline), a disabled one,
// and a few dozen tasks in every state.
import { mayRunMock } from "./adminMock";
import type { Api } from "../client";
import type { ItemShown, BuildEnv, BuildFeatureName, BuildFeatures, BuildTask, PrBuildScope, BuildTaskDetail, TaskResult, TaskState, TaskStep, User } from "../types";
import { NOW, REPOS } from "./fixtures";
import { cachesMock } from "./cachesMock";
import { runningSteps } from "../../../../src/build/plan-runs.ts";

const wait = <T>(v: T, ms = 60) => new Promise<T>((r) => setTimeout(() => r(structuredClone(v)), ms));
const iso = (msAgo: number) => new Date(NOW - msAgo).toISOString();
const MIN = 60_000;
const HOUR = 3_600_000;

const envs: BuildEnv[] = [
  {
    id: "sandbox", label: "Local sandbox", kind: "local-sandbox", enabled: true, online: true, lastSeenAt: iso(4_000), slots: 2, running: 0, tasks: [], version: "0.4.1", pausedReason: null, confidential: false, settings: null,
    capabilities: { os: "linux", arch: "x86_64", cpus: 16, memGb: 48, diskGb: 210, display: false, gpu: false, toolchains: ["node-24", "rust-stable"] },
  },
  {
    id: "build-a", label: "Build server A", kind: "remote", enabled: true, online: true, lastSeenAt: iso(9_000), slots: 4, running: 0, tasks: [], version: "0.4.1", pausedReason: null, confidential: false, settings: null,
    capabilities: { os: "linux", arch: "x86_64", cpus: 64, memGb: 256, diskGb: 1800, display: true, gpu: true, toolchains: ["java-21", "node-24", "rust-stable", "rust-nightly"] },
  },
  {
    id: "build-b", label: "Build server B", kind: "remote", enabled: true, online: true, lastSeenAt: iso(12_000), slots: 4, running: 0, tasks: [], version: "0.4.0", pausedReason: "disk 12 GB free (needs 20)", confidential: false, settings: null,
    capabilities: { os: "linux", arch: "aarch64", cpus: 32, memGb: 128, diskGb: 900, display: false, gpu: false, toolchains: ["node-24", "rust-stable"] },
  },
  {
    id: "mac-mini", label: "Mac mini", kind: "remote", enabled: true, online: false, lastSeenAt: iso(3 * HOUR), slots: 1, running: 0, tasks: [], version: "0.3.2", pausedReason: null, confidential: false, settings: null,
    capabilities: { os: "macos", arch: "aarch64", cpus: 10, memGb: 32, diskGb: 400, display: true, gpu: true, toolchains: ["rust-stable"] },
  },
  {
    id: "cluster", label: "Cluster pods", kind: "kubernetes", enabled: true, online: true, lastSeenAt: iso(3_000), slots: 4, running: 1, tasks: [], version: null, pausedReason: null, confidential: false,
    capabilities: {
      os: "linux", arch: "x86_64", cpus: 4, memGb: 8, diskGb: 40, display: false, gpu: false, toolchains: [],
      warm: [{ key: "deckcraft", commit: "3f9c1e07a2b4d8e6f0a1b2c3d4e5f60718293a4b", nodes: 6, of: 6 }, { key: "photocraft", commit: "a07b3c9d1e2f4a5b6c7d8e9f0a1b2c3d4e5f6071", nodes: 4, of: 6 }],
    },
    settings: {
      namespace: "craft-builds", image: null, toolchainImages: {}, workerUrl: "http://autocraft-worker-api.craft.svc:8981", cpuRequest: "4", cpuLimit: "16", memoryRequest: "4Gi", memoryLimit: "8Gi",
      maxPodMemory: "64Gi", capacity: "cluster", nodeReserveCpu: "0", nodeReserveMemory: "0", priorityClassName: null, workspacePriority: "craft",
      ephemeralRequest: "4Gi", ephemeralLimit: "16Gi", storage: "40Gi", storageClass: "local-path", deadlineSec: 10800, maxStepSec: 7200, testTargetSec: 120, testCpuMax: 8, runtimeClassName: null, arch: "x86_64", display: false,
      workspaceSlots: 12, workspaceCpuRequest: "2", workspaceCpuLimit: "16", workspaceMemoryRequest: "12Gi", workspaceMemoryLimit: "40Gi",
      workspaceEphemeralRequest: "4Gi", workspaceEphemeralLimit: "16Gi", workspaceStorage: "40Gi", sccacheUrl: null,
      warmWriter: false, cacheWriteUrl: null, writerSecret: null, signingSecret: null, crateMirror: null, postgresImage: null,
    },
  },
  { id: "old-box", label: "Old build box", kind: "remote", enabled: false, online: false, lastSeenAt: iso(9 * 24 * HOUR), slots: 2, running: 0, tasks: [], version: null, pausedReason: null, confidential: true, settings: null, capabilities: null },
];

const PLAN: TaskStep[] = [
  { name: "fetch deps", cmd: ["cargo", "fetch", "--locked"], network: "fetch", timeoutSec: 600 },
  { name: "build", cmd: ["cargo", "build", "--offline", "--locked"], network: "none", timeoutSec: 1800 },
  { name: "test", cmd: ["cargo", "test", "--offline", "--lib"], network: "none", timeoutSec: 1800, artifacts: ["junit.xml"] },
  { name: "screenshot", cmd: ["sh", "-c", "./scripts/shot.sh"], network: "none", timeoutSec: 300, artifacts: ["shot-*.png"] },
];

/** A Node repository's plan: its checks run at the same time after the fetch. */
const PARALLEL_PLAN: TaskStep[] = [
  { name: "fetch deps", cmd: ["pnpm", "install", "--frozen-lockfile"], network: "fetch", timeoutSec: 600 },
  { name: "check", cmd: ["pnpm", "run", "check"], network: "none", timeoutSec: 900, parallel: "ci" },
  { name: "test", cmd: ["pnpm", "run", "test"], network: "none", timeoutSec: 1800, parallel: "ci", cpuFromRequest: true },
  { name: "test:pg", cmd: ["pnpm", "run", "test:pg:suite"], network: "none", timeoutSec: 1800, parallel: "ci", postgres: true },
];

/** The steps the mock task runs now; the mock has no log position, so a sequential stage runs its first step without a result. Only a pod runs a parallel run's steps at the same time. */
const runningOf = (t: BuildTask): string[] =>
  t.state === "running" || t.state === "claimed" ? runningSteps(t.plan, t.results, null, envs.find((e) => e.id === t.envId)?.kind === "kubernetes").map((i) => t.plan[i]!.name) : [];

/** The log of the parallel plan's task: its steps' output arrives interleaved while they run. */
const PARALLEL_LOG = (t: BuildTask) => `[fetch deps] pnpm install --frozen-lockfile
Lockfile is up to date, resolution step is skipped
Packages: +1184
Done in 21.3s
[check] pnpm run check
[test] pnpm run test
[test:pg] pnpm run test:pg:suite
[check] > ${t.repo}@0.9.3 check /work/src
[test] > ${t.repo}@0.9.3 test /work/src
[test:pg] > ${t.repo}@0.9.3 test:pg:suite /work/src
[check] tsc --noEmit
[test] ℹ tests 812
[test:pg] ℹ tests 640
`;

const LOG = (t: BuildTask) => t.plan === PARALLEL_PLAN ? PARALLEL_LOG(t) : `[fetch deps] cargo fetch --locked
    Updating crates.io index
  Downloaded 214 crates (31.2 MB) in 4.81s
[build] cargo build --offline --locked
   Compiling libc v0.2.159
   Compiling serde v1.0.210
   Compiling ${t.repo} v0.9.3 (/work/src)
    Finished \`dev\` profile [unoptimized + debuginfo] target(s) in 3m 12s
[test] cargo test --offline --lib
running 412 tests
test result: ok. 412 passed; 0 failed; 0 ignored; finished in 18.40s
`;

const PATCH = `diff --git a/crates/codecs/tests/autocraft_regression_1287.rs b/crates/codecs/tests/autocraft_regression_1287.rs
new file mode 100644
--- /dev/null
+++ b/crates/codecs/tests/autocraft_regression_1287.rs
@@ -0,0 +1,12 @@
+use codecs::png::decode;
+
+#[test]
+fn decodes_16bit_rgba() {
+    let data = include_bytes!("data/rgba16.png");
+    let img = decode(data).unwrap();
+    assert_eq!(img.stride(), 8192);
+}
`;

const N = [2214, 2230, 1187, 640, 3302, 905, 2511, 77];
const shownPr = (n: number): ItemShown => ({ kind: "pr", state: "open", title: `Example change for the batch build, part ${n % 100}` });
let id = 900;
function make(state: TaskState, agoMin: number, over: Partial<BuildTask> = {}): BuildTask {
  const t = build(state, agoMin, over);
  return { ...t, item: t.number === null ? null : shownPr(t.number) };
}
function build(state: TaskState, agoMin: number, over: Partial<BuildTask>): BuildTask {
  const repo = REPOS[id % REPOS.length]!;
  const queuedAt = iso(agoMin * MIN);
  const active = state === "claimed" || state === "running";
  const envId = state === "queued" ? null : (over.envId ?? (id % 3 === 0 ? "build-a" : "sandbox"));
  const steps = active || state === "queued" ? [] : PLAN.slice(0, state === "failed" ? 2 : 3);
  const results: TaskResult[] = steps.map((s, i) => ({ step: s.name, exitCode: state === "failed" && i === steps.length - 1 ? 101 : 0, durationMs: 4_000 + i * 70_000, timedOut: false, ...(id % 3 === 2 ? {} : { peakMemBytes: [1.4e9, 3.2e9, 5.8e9][i % 3], ...(state === "failed" && i === steps.length - 1 && id % 2 === 0 ? { oomKilled: true } : {}) }) }));
  const started = state === "queued" ? null : iso((agoMin - 1) * MIN);
  return {
    id: ++id, jobId: null, step: "verify", repo, number: N[id % N.length]!, headSha: (id * 7919).toString(16).padStart(8, "0").repeat(5), baseSha: null,
    requires: id % 4 === 0 ? { display: true } : { os: "linux" }, priority: 0, plan: PLAN,
    state, envId, envLabel: envs.find((e) => e.id === envId)?.label ?? null, cancelRequested: false,
    queuedAt, claimedAt: started, startedAt: state === "claimed" ? null : started,
    endedAt: active || state === "queued" ? null : iso((agoMin - 6) * MIN), heartbeatAt: active ? iso(8_000) : null,
    results, artifacts: state === "done" ? [{ name: "junit.xml", bytes: 18_400, contentType: "application/xml" }, { name: "shot-main.png", bytes: 212_000, contentType: "image/png" }] : [],
    summary: state === "done" ? "build and 412 tests passed" : state === "failed" ? "test failed: 3 of 412" : state === "cancelled" ? "Cancelled before it started." : null,
    patchBytes: null, warm: id % 2 === 0 ? { key: "main-3f9a2c1", role: "use" } : null, batch: null, item: null, baseline: null,
    sandbox: id % 2 === 0 ? { image: "craft-sandbox/rust-stable-0123456789abcdef", baseImage: "docker.io/library/rust:1-bookworm", packages: ["mesa-vulkan-drivers", "pkg-config"], checkouts: [{ repo: "fonts", ref: "b076417b5880bd4154bd22f00695b1d28c6bea83" }, { repo: "strings", ref: null }] } : null,
    ...over,
  };
}

const TASKS: BuildTask[] = [
  make("running", 4, {
    step: "merge-batch", number: null, patchBytes: PATCH.length, warm: { key: "main-3f9a2c1", role: "use" },
    batch: { id: 1, branch: "integration-app-20261102-1", fork: "bot/app", commitSha: "c0ffee00".repeat(5), baseSha: "ba5e0000".repeat(5), prs: [N[1]!, N[2]!, N[3]!], shown: [N[1]!, N[2]!, N[3]!].map(shownPr) },
  }),
  make("done", 30, { number: null, warm: { key: "main-3f9a2c1", role: "build" }, baseline: { branch: "main" } }),
  make("queued", 2, { warm: { key: "main-3f9a2c1", role: "build" }, requires: { display: true, minMemGb: 64 } }), make("queued", 3, { patchBytes: PATCH.length }), make("queued", 7, { requires: { os: "macos" } }),
  make("running", 9, { envId: "build-a", envLabel: "Build server A", results: [{ step: "fetch deps", exitCode: 0, durationMs: 6_000, timedOut: false }] }),
  make("running", 14, { envId: "sandbox", envLabel: "Local sandbox", results: [] }),
  make("running", 6, { envId: "cluster", envLabel: "Cluster pods", plan: PARALLEL_PLAN, results: [{ step: "fetch deps", exitCode: 0, durationMs: 21_000, timedOut: false }] }),
  make("claimed", 1, { envId: "sandbox", envLabel: "Local sandbox" }),
  make("queued", 5, { step: "fix-check", number: null, patchBytes: PATCH.length, summary: "Waiting for a confidential build environment." }),
  ...[25, 40, 64, 90, 130, 190, 260, 400, 520, 700, 900, 1300, 1700, 2200, 3000].map((m, i) => make(i % 5 === 3 ? "failed" : i === 6 ? "cancelled" : "done", m, i === 0 ? { patchBytes: PATCH.length } : {})),
];
TASKS.sort((a, b) => b.id - a.id);
const used = (e: string) => TASKS.filter((t) => t.envId === e && (t.state === "running" || t.state === "claimed")).length;
for (const e of envs) {
  const on = TASKS.filter((t) => t.envId === e.id && (t.state === "running" || t.state === "claimed")).sort((a, b) => a.id - b.id);
  e.running = used(e.id);
  e.tasks = on.map((t) => ({ id: t.id, step: t.step, repo: t.repo, number: t.number, runningSteps: runningOf(t), startedAt: t.startedAt ?? t.claimedAt ?? iso(0) }));
}

export function createBuildMock(me: User, changed: () => void): Pick<Api, "envs" | "tasks" | "buildFeatures"> {
  const featureOn = new Set<string>(["implement:designcraft", "implement:photocraft", "push-tests:designcraft", "pr-builds:photocraft", "pr-builds:pdfcraft"]);
  const scopes: Record<string, PrBuildScope> = { pdfcraft: "all" };
  let perDay = 10;
  const SHOWN: BuildFeatureName[] = ["push-tests", "batch-build", "implement"];
  const SCOPED: Partial<Record<BuildFeatureName, boolean>> = { "push-tests": true, "batch-build": true, "pr-builds": true, implement: true };
  const features = (): BuildFeatures => ({
    features: (Object.keys(SCOPED) as BuildFeatureName[]).map((feature) => ({
      feature, on: !SCOPED[feature] && featureOn.has(feature), repoScoped: !!SCOPED[feature], shown: SHOWN.includes(feature),
      repos: SCOPED[feature] ? REPOS.filter((r) => featureOn.has(`${feature}:${r}`)) : [],
    })),
    repos: [...REPOS],
    manageable: REPOS.filter((r) => mayRunMock(me, r)),
    prBuilds: { scopes: Object.fromEntries(REPOS.map((r) => [r, scopes[r] ?? "outside"])), perDay },
  });
  const visible = (t: BuildTask) => me.role === "operator" || t.repo !== "vault";
  const operator = () => {
    if (me.role !== "operator") throw new Error("only operators change build environments");
  };
  return {
    buildFeatures: {
      list: () => wait(features()),
      async set(input) {
        if (SHOWN.includes(input.feature) && input.repo && input.on !== undefined && input.scope === undefined && input.perDay === undefined) {
          if (!mayRunMock(me, input.repo)) throw new Error("only an operator, or a maintainer with write access to the repo, switches its build features");
        } else operator();
        if (SCOPED[input.feature] && input.on !== undefined && !input.repo) throw new Error(`${input.feature} is switched per repo: repo is required`);
        const k = input.repo ? `${input.feature}:${input.repo}` : input.feature;
        if (input.scope && input.repo) scopes[input.repo] = input.scope;
        if (input.perDay !== undefined) perDay = input.perDay;
        if (input.on === true) featureOn.add(k);
        else if (input.on === false) featureOn.delete(k);
        changed();
        return wait(features());
      },
    },
    envs: {
      list: () => wait(envs.filter((e) => e.enabled || me.role !== "viewer")),
      async create(input) {
        operator();
        if (!/^[a-z][a-z0-9-]{1,30}[a-z0-9]$/.test(input.id)) throw new Error("id must be 3 to 32 lowercase letters, digits or hyphens, starting with a letter");
        if (envs.some((e) => e.id === input.id)) throw new Error(`environment ${input.id} exists`);
        const env: BuildEnv = { id: input.id, label: input.label, kind: input.kind, enabled: true, online: false, lastSeenAt: null, slots: input.slots, running: 0, tasks: [], capabilities: null, version: null, pausedReason: null, confidential: input.confidential ?? false, settings: null };
        envs.push(env);
        changed();
        return wait({ env, key: `cwk_${input.id}_Zr4mQ0vJp8XwL2nT7bKd1HsYcE9uAf3GiO5xVjR6MqN` }, 40);
      },
      async update(id, input) {
        operator();
        const e = envs.find((x) => x.id === id);
        if (!e) throw new Error("no such environment");
        if (input.label !== undefined) e.label = input.label.trim();
        if (input.enabled !== undefined) e.enabled = input.enabled;
        if (input.slots !== undefined) e.slots = input.slots;
        if (input.confidential !== undefined) e.confidential = input.confidential;
        changed();
        return wait(e, 30);
      },
      async rotateKey(id) {
        operator();
        if (!envs.some((x) => x.id === id)) throw new Error("no such environment");
        return wait({ key: `cwk_${id}_Hq8LwN2cT5vB0xYzR3mKd7JpEa9UsGf1iO6XtVjQ4Mn` }, 40);
      },
      caches: () => wait(cachesMock({ done: TASKS.filter((t) => t.state === "done").map((t) => t.id), failed: TASKS.filter((t) => t.state === "failed").map((t) => t.id) })),
    },
    tasks: {
      list(f) {
        const rows = TASKS.filter(
          (t) => visible(t) && (!f.state || (f.state === "active" ? ["queued", "claimed", "running"].includes(t.state) : t.state === f.state)) && (!f.env || t.envId === f.env) && (!f.repo || t.repo === f.repo) && (!f.cursor || t.id < Number(f.cursor)),
        );
        const limit = f.limit ?? 50;
        const tasks = rows.slice(0, limit);
        return wait({ tasks, next: rows.length > limit ? String(tasks[tasks.length - 1]!.id) : null }, 80);
      },
      get(taskId) {
        const t = TASKS.find((x) => x.id === taskId && visible(x));
        if (!t) throw new Error("no such task");
        const logged = t.state !== "queued";
        const d: BuildTaskDetail = { ...t, logTail: logged ? LOG(t) : "", logBytes: logged ? LOG(t).length : 0, logTruncated: false, patch: t.patchBytes ? PATCH : null, canCancel: mayRunMock(me, t.repo), runningSteps: runningOf(t) };
        return wait(d);
      },
      async cancel(taskId) {
        operator();
        const t = TASKS.find((x) => x.id === taskId);
        if (!t) throw new Error("no such task");
        if (t.state === "queued") Object.assign(t, { state: "cancelled", endedAt: new Date(NOW).toISOString(), summary: "Cancelled before it started." });
        else t.cancelRequested = true;
        changed();
        return wait(t, 30);
      },
    },
  };
}
