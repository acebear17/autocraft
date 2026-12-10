// The wait line's records (src/sched/wait-line.ts): a waiting task's place follows its dispatcher's own order, the order key is a
// staff reader's only, and work that waits on no queue gets no line.
import { test } from "node:test";
import assert from "node:assert/strict";
import { buildRecord, callRecord, githubRecord, launchRecord, waitLineText, type LaunchRow, type WaitRecord } from "../src/sched/wait-line.ts";
import { buildRoom, claimableBuilds, needOf } from "../src/sched/wait-read.ts";
import { byClaimOrder, chooseTasks } from "../src/build/choose.ts";
import { AUTOCRAFT_CI_STEP, PRIVATE_STEPS, WARM_STEP, type ClaimInputs, type EnvRecord, type TaskRecord } from "../src/data/build/index.ts";
import type { Config, TrackedRepo } from "../src/data/control/index.ts";
import { placeIn, type AheadView } from "../src/runner/core-route.ts";
import { waitFor } from "../src/dash/api/v2/common.ts";
import type { WaitBuildTask } from "../src/data/sched/index.ts";
import type { QueuedCall } from "../src/remote/queue-view.ts";
import type { Wait } from "../src/item/contract.ts";

const NOW = Date.parse("2026-12-03T12:00:00Z");
const ago = (min: number): string => new Date(NOW - min * 60_000).toISOString();

/** A small deterministic generator, so a failing case can be found again. */
function rng(seed: number): (n: number) => number {
  let s = seed >>> 0;
  return (n) => {
    s = (s * 1664525 + 1013904223) >>> 0;
    return s % n;
  };
}

test("a build task's place has before it exactly the tasks the claim takes first: a higher priority, or the same and older", () => {
  for (let seed = 1; seed <= 200; seed++) {
    const r = rng(seed);
    const tasks: WaitBuildTask[] = Array.from({ length: 1 + r(25) }, (_, i) => ({ id: i + 1, repo: "app", number: 1 + r(8), priority: [0, -5, -10, -20][r(4)]!, queuedAt: ago(30 - i) }));
    for (const t of tasks) {
      const item = { repo: "app", number: t.number! };
      const rec = buildRecord([...tasks].reverse(), item, null)!;
      const first = tasks.filter((x) => x.number === t.number).sort((a, b) => b.priority - a.priority || a.id - b.id)[0]!;
      const before = tasks.filter((x) => x.priority > first.priority || (x.priority === first.priority && x.id < first.id));
      assert.equal(rec.place, before.length + 1, `seed ${seed}`);
      assert.equal(rec.of, tasks.length);
    }
  }
});

const REPOS = ["app", "lib", "web"] as const;

/** A generated world of the build claim: repos on and off, switches, started PRs, environments of every kind and state, and queued tasks. */
function claimWorld(r: (n: number) => number): { envs: EnvRecord[]; inputs: ClaimInputs; config: Config } {
  const tracked = new Map<string, TrackedRepo>(REPOS.flatMap((name) => (r(5) === 0 ? [] : [[name, { name, on: r(2) === 0, switchedBy: null, switchedAt: null, addedBy: null, addedAt: null }] as const])));
  const off = new Set(REPOS.flatMap((repo) => ["pr-builds", "nightly"].flatMap((f) => (r(3) === 0 ? [`${f}:${repo}`] : []))));
  const config = { repo: (repo: string) => ({ buildFeature: (f: string) => !off.has(`${f}:${repo}`) }) } as unknown as Config;
  const startedRefs = new Set(REPOS.flatMap((repo) => [1, 2, 3, 4, 5, 6].flatMap((n) => (r(3) === 0 ? [`${repo}#${n}`] : []))));
  const envs: EnvRecord[] = Array.from({ length: 1 + r(3) }, (_, i) => {
    const kind = (["local-sandbox", "remote", "kubernetes"] as const)[r(3)]!;
    return {
      id: `e${i}`, label: `e${i}`, kind, enabled: r(5) !== 0, online: true, lastSeenAt: null, slots: 1000, running: 0, tasks: [],
      capabilities: r(6) === 0 ? null : { os: r(4) === 0 ? "macos" : "linux", arch: "x86_64", cpus: 8, memGb: 32, diskGb: 100, display: false, gpu: r(2) === 0, toolchains: ["rust-stable", "node-24"].filter(() => r(3) !== 0) },
      version: null, pausedReason: r(6) === 0 ? "disk full" : null, confidential: r(6) === 0,
      settings: kind === "kubernetes" ? { warmWriter: r(4) === 0, crateMirror: r(2) === 0 ? "10.0.0.1" : null } : null,
      keyHash: "", health: null, confidentialOnlineAt: null, operatorSlots: 1000, reportedSlots: null, reportedWorkspaceSlots: null, confidentialSince: null, updatedBy: null, updatedAt: null, createdAt: ago(60),
    } as unknown as EnvRecord;
  });
  const steps = ["pr-build", "pr-build", "pr-build", "nightly", "verify", "smoke-test", AUTOCRAFT_CI_STEP, WARM_STEP, "merge-batch", ...PRIVATE_STEPS];
  const batches: ClaimInputs["batches"] = new Map();
  const candidates: TaskRecord[] = Array.from({ length: 1 + r(30) }, (_, i) => {
    const id = i + 1, repo = REPOS[r(3)]!, step = steps[r(steps.length)]!;
    const number = step === "nightly" || step === WARM_STEP || step === "merge-batch" ? null : 1 + r(6);
    if (step === "merge-batch") batches.set(id, { id, repo, branch: "b", commitSha: "c", baseSha: "b", fork: null, members: [1 + r(6), 1 + r(6)] });
    const requires = { ...(r(4) === 0 && { os: "macos" as const }), ...(r(4) === 0 && { gpu: true }), ...(r(3) === 0 && { toolchains: [["rust-stable", "node-24"][r(2)]!] }) };
    return {
      id, jobId: null, step, repo, number, headSha: "h", baseSha: r(4) === 0 ? null : "b", requires, priority: [0, -5, -10][r(3)]!,
      plan: [{ name: "build", cmd: ["make"], network: r(4) === 0 ? "mirror" : "fetch", timeoutSec: 60 }], state: "queued", envId: null, attempts: 0, queuedAt: ago(40 - i),
      claimedAt: null, startedAt: null, endedAt: null, heartbeatAt: null, cancelRequestedAt: null, results: [], summary: null, logBytes: 0, artifactBytes: 0,
      hasPatch: r(4) === 0, warmKey: null, warmRole: null, warmImage: null, warmVersion: null, warmRev: null, sandbox: null,
    };
  });
  const inputs: ClaimInputs = { env: null, running: 0, candidates, otherEnvs: [], sizings: new Map(), warm: new Map(), startedRefs, batches, repinMovers: new Map(), tracked, pendingUpdate: null };
  return { envs, inputs, config };
}

test("a build task's place counts only the queued tasks some environment would take: 1 plus those the claim takes first, of all of them", async () => {
  let dropped = 0, offPrBuilds = 0;
  for (let seed = 1; seed <= 200; seed++) {
    const r = rng(seed);
    const { envs, inputs, config } = claimWorld(r);
    // The oracle: what the claim itself would pick, given room for every candidate, on each environment but the warm producer (its builds are its own); chooseTasks picks nothing on a disabled, paused or capability-less one.
    const taken = new Set<number>();
    for (const env of envs) {
      if (env.kind === "kubernetes" && (env.settings as { warmWriter: boolean }).warmWriter) continue;
      const chosen = await chooseTasks({ ...inputs, env }, { free: 1000, nowMs: NOW, config, warmMinIntervalMinutes: 0 });
      for (const p of chosen.picks) taken.add(p.id);
    }
    const union = inputs.candidates.filter((t) => taken.has(t.id));
    const line = claimableBuilds(envs, inputs, config);
    dropped += inputs.candidates.length - line.length;
    for (const t of inputs.candidates) {
      if (t.number === null) continue;
      const item = { repo: t.repo, number: t.number };
      const rec = buildRecord(line, item, null);
      const first = union.filter((x) => x.repo === t.repo && x.number === t.number).sort(byClaimOrder)[0];
      if (!first) {
        assert.equal(rec, null, `seed ${seed}: no environment takes a task of ${t.repo}#${t.number}`);
        if (t.step === "pr-build" && !config.repo(t.repo).buildFeature("pr-builds")) offPrBuilds++;
        continue;
      }
      assert.ok(rec, `seed ${seed}`);
      assert.equal(rec.place, union.filter((x) => byClaimOrder(x, first) < 0).length + 1, `seed ${seed}: ${t.repo}#${t.number}`);
      assert.equal(rec.of, union.length, `seed ${seed}`);
    }
  }
  assert.ok(dropped > 0 && offPrBuilds > 0, "the worlds hold tasks no environment takes, a switched-off repo's PR builds among them");
});

test("the build room counts only environments that may run a PR build: not the warm producer, a confidential one or one holding the signing key", () => {
  const env = (o: Record<string, unknown>): EnvRecord =>
    ({ id: "e", kind: "kubernetes", enabled: true, online: true, confidential: false, capabilities: {}, settings: {}, slots: 1, running: 0, ...o }) as unknown as EnvRecord;
  const plain = env({ id: "plain", slots: 4, running: 1 });
  const confidential = env({ id: "conf", confidential: true, slots: 3, running: 3 });
  const signer = env({ id: "signer", kind: "worker", capabilities: { warmSigner: true }, slots: 2, running: 2 });
  const producer = env({ id: "warm", settings: { warmWriter: true }, slots: 5, running: 5 });
  const disabled = env({ id: "off", enabled: false, slots: 6, running: 0 });
  const paused = env({ id: "paused", pausedReason: "disk full", slots: 7, running: 0 });
  const unreported = env({ id: "new", capabilities: null, slots: 8, running: 0 });
  const silent = env({ id: "silent", online: false, slots: 9, running: 0 });
  const room = buildRoom([plain, confidential, signer, producer, disabled, paused, unreported, silent])!;
  assert.deepEqual(room, buildRoom([plain]), "only the environment that may run a PR build counts");
  assert.ok(room.running < room.slots, "busy slots no PR build can use do not hide free ones");
  assert.equal(buildRoom([confidential, signer]), null, "no environment that may run a PR build: no room");
});

test("a requested workspace starts after item sessions' ones and older requests of its kind; with workspace_wait_park, also after every one of its kind whose call is leased", () => {
  for (let seed = 1; seed <= 200; seed++) {
    const r = rng(seed);
    const rows: LaunchRow[] = Array.from({ length: 1 + r(12) }, (_, i) => ({ id: 100 - i * 3, state: ["requested", "requested", "ready", "starting"][r(4)]!, stateAt: ago(i), session: r(3) !== 0 }));
    const leased = new Set(rows.filter(() => r(2) === 0).map((w) => w.id));
    const bound = (w: LaunchRow) => (leased.has(w.id) ? "leased" as const : "queued" as const);
    const requested = rows.filter((w) => w.state === "requested");
    for (const w of requested) {
      // An item session's workspace comes before any other; within each kind, the order is as before.
      const before = (x: LaunchRow) => x.session && !w.session;
      const kind = requested.filter((x) => x.session === w.session);
      const plain = launchRecord(rows, w.id, null, null)!;
      assert.equal(plain.place, requested.filter(before).length + kind.filter((x) => x.id < w.id).length + 1, `seed ${seed}`);
      const park = launchRecord(rows, w.id, bound, null)!;
      const ahead = [...requested.filter(before), ...kind.filter((x) => (leased.has(x.id) && !leased.has(w.id)) || (leased.has(x.id) === leased.has(w.id) && x.id < w.id))];
      assert.equal(park.place, ahead.length + 1, `seed ${seed}`);
      assert.equal(park.of, requested.length);
    }
    for (const w of rows.filter((x) => x.state !== "requested")) assert.equal(launchRecord(rows, w.id, null, null), null, "a started workspace waits in no line");
  }
});

test("a held write's place follows the budget's retry order, among the writes that budget holds", () => {
  const paced = [
    { id: 1, repo: "app", number: 1, nextAt: ago(1), createdAt: ago(9), ref: "budget:app on o" },
    { id: 2, repo: "app", number: 2, nextAt: ago(5), createdAt: ago(3), ref: "budget:app on o" },
    { id: 3, repo: "app", number: 3, nextAt: ago(9), createdAt: ago(9), ref: "rate-limit" },
  ];
  const one = githubRecord(paced, { repo: "app", number: 1 }, "budget:app on o", 0)!;
  const two = githubRecord(paced, { repo: "app", number: 2 }, "budget:app on o", 0)!;
  assert.ok(two.place < one.place, "the write tried again first is ahead");
  assert.equal(one.of, 2, "writes another limit holds are not counted");
});

const call = (o: Partial<QueuedCall>): QueuedCall => ({
  id: 1, step: "task", promptId: "task.review", tier: "top", model: "m", refs: [], repos: ["app"], forLogin: null, waitedMs: 60_000, followUp: false, gating: false,
  pickedBy: null, pickUntil: null, seenAt: NOW, lastError: null, why: { code: "behind", text: "3 calls ahead" }, ahead: 3, of: 9, cls: 1, ...o,
});

test("a queued call reads a place only while the queue is why it waits", () => {
  const rec = callRecord(call({}), null, NOW)!;
  assert.equal(rec.place, 4);
  assert.ok(rec.place <= rec.of);
  for (const code of ["picked", "session", "bound", "bound-off", "owner-off", "login", "no-runner", "manual-only", "no-repo-access", "task-off", "items-off"] as const) {
    assert.equal(callRecord(call({ why: { code, text: "x" } }), null, NOW), null, code);
  }
});

test("the routing place counts each item once, at its first queued task", () => {
  const e = (item: string) => ({ item, rank: 2, weight: 1, route: null });
  const a = { view: {}, order: [e("app#1"), e("app#1"), e("app#2"), e("app#3"), e("app#2")] } as unknown as AheadView;
  assert.deepEqual([1, 2, 3].map((n) => placeIn(a, `app#${n}`)?.place), [1, 2, 3]);
  assert.equal(placeIn(a, "app#2")?.of, 3);
  assert.equal(placeIn(a, "app#9"), null);
});

test("only work that waits on a queue gets a record: not an author, CI or a pause", () => {
  const waiting = (wait: Wait) => needOf({ row: { state: "waiting", wait }, call: null, workspace: null });
  const since = ago(5);
  assert.equal(waiting({ kind: "author", ref: "login:lee", since, detail: { what: "push" } }), null);
  assert.equal(waiting({ kind: "ci", ref: "head:abc", since, detail: { head: "abc", running: 1, total: 2 } }), null);
  assert.equal(waiting({ kind: "paused", ref: "switch:app", since, detail: { by: "switch" } }), null);
  assert.equal(waiting({ kind: "pod", ref: "workspace:app", since, detail: { pool: "workspace", unhealthy: "pods" } }), null, "an unhealthy pool is no queue");
  assert.deepEqual(waiting({ kind: "ci", ref: "head:abc", since, detail: { head: "abc", running: 0, total: 0, build: true } }), { kind: "build" });
  assert.deepEqual(needOf({ row: { state: "working", wait: null }, call: null, workspace: null }), { kind: "runner" }, "a working item's queued task waits in the routing pass");
});

test("the order key is a staff reader's; the next unit's time is said only once it is known", () => {
  const rec: WaitRecord = { resource: "build", place: 7, of: 31, room: { busy: 80, total: 80 }, freesAt: null, since: NOW - 40 * 60_000, order: { kind: "build", priority: -5 } };
  const line = waitLineText(rec, NOW);
  assert.ok(!line.text.includes(line.order));
  const known = waitLineText({ ...rec, freesAt: NOW + 4 * 60_000 }, NOW);
  assert.ok(known.text.length > line.text.length, "a known time adds to the line");
  const v = { resource: "build" as const, ...line };
  const sees = () => true;
  assert.equal(waitFor(v, { staff: false, sees })?.order, null);
  assert.equal(waitFor(v, { staff: true, sees })?.order, line.order);
  assert.equal(waitFor(v, { staff: true, sees: () => false }), null, "text the reader may not read is left out");
  assert.equal(waitFor(null, { staff: true, sees }), null);
});
