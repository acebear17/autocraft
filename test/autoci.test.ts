// AutoCraft CI (src/autoci): a new head gets a build task and an in-progress "AutoCraft CI" check; a newer PR head supersedes the
// older run (task cancelled, check completed as cancelled); the default branch keeps its oldest run while none has completed since;
// AutoCraft's CI readers count the check as CI while still leaving out AutoCraft's own merge check; a check that ended without a
// verdict on the code is told from a failure a CI fix reads, and the default branch's such run runs again a bounded number of times.
import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import { ACTIVE_MAX, ciPass } from "../src/autoci/index.ts";
import { openBurst } from "../src/data/merge/index.ts";
import { finalOutput, liveOutput, LOG_TEXT_MAX } from "../src/autoci/report.ts";
import { packagesMissingText } from "../src/build/pods.ts";
import { LOCK_SOURCE_EXIT, SOURCE_REFUSED } from "../src/worker/node.ts";
import type { TaskResult, TaskStep } from "../web/src/api/types.ts";
import { parseChecks } from "../src/github/pr-checks.ts";
import { reposWithNoCi } from "../src/merge/no-ci.ts";
import type { ExecResult } from "../src/github/exec.ts";
import { T0, T1, world, type World } from "./world-db.ts";

let current: World | null = null;
afterEach(() => { current?.close(); current = null; });

const sha = (c: string): string => c.repeat(40);
type Call = { method: string; path: string; body: { name?: string; head_sha?: string; status?: string; conclusion?: string; details_url?: string; output?: { title?: string } } };

async function pass(w: World, calls: Call[]): Promise<void> {
  let id = 100 + calls.length;
  await ciPass(w.db, {
    mint: async () => "installation-token",
    exec: async (cmd, args, opts): Promise<ExecResult> => {
      assert.equal(cmd, "gh");
      calls.push({ method: args[2]!, path: args[3]!, body: JSON.parse(opts?.input ?? "{}") as Call["body"] });
      return { code: 0, stdout: JSON.stringify({ id: id++ }), stderr: "" };
    },
  });
}

const mainHead = (w: World, head: string, at: string) => w.db.prepare("INSERT INTO main_ci (repo, head_sha, branch, state, failing, checks, first_seen_at, state_changed_at, updated_at) VALUES ('app', ?, 'main', 'running', '[]', '[]', ?, ?, ?)").run(head, at, at, at);
const tasks = (w: World) => w.rows("SELECT id, number, head_sha AS head, state FROM build_tasks WHERE step = 'autocraft-ci' ORDER BY id");

test("a new head runs and posts its check; a newer head supersedes the PR's run; the default branch keeps its oldest run", async (t) => {
  const w = (current = await (await world()).repo());
  const baseUrl = process.env.AUTOCRAFT_BASE_URL;
  t.after(() => { if (baseUrl === undefined) delete process.env.AUTOCRAFT_BASE_URL; else process.env.AUTOCRAFT_BASE_URL = baseUrl; });
  process.env.AUTOCRAFT_BASE_URL = "https://dash.invalid";
  await w.pr(1, { head: sha("a") });
  await w.db.prepare("UPDATE items SET base_ref = 'main' WHERE repo = 'app' AND number = 1").run();
  await mainHead(w, sha("1"), T0);
  await w.db.prepare("INSERT INTO settings (key, value) VALUES ('ci:app', 'autocraft')").run();
  // The repo's CI is AutoCraft's: it counts as having CI before any check of it was read.
  assert.equal((await reposWithNoCi(w.db, ["app"])).has("app"), false);

  const calls: Call[] = [];
  await pass(w, calls);
  assert.deepEqual((await tasks(w)).map((t) => [t.number, t.head, t.state]), [[null, sha("1"), "queued"], [1, sha("a"), "queued"]]);
  assert.deepEqual(calls.map((c) => [c.method, c.body.head_sha, c.body.status]), [["POST", sha("1"), "in_progress"], ["POST", sha("a"), "in_progress"]]);
  assert.ok(calls.every((c) => c.body.name === "AutoCraft CI" && /^https:\/\/dash\.invalid\/ci\/\d+\/log$/.test(c.body.details_url ?? "")));

  // The PR moves to b and the default branch to 2: the PR's run at a ends; the branch's run at 1 stays, none having completed.
  calls.length = 0;
  await w.db.prepare("UPDATE items SET head_oid = ? WHERE repo = 'app' AND number = 1").run(sha("b"));
  await mainHead(w, sha("2"), T1);
  await w.db.prepare("UPDATE build_tasks SET state = 'running', started_at = ? WHERE step = 'autocraft-ci'").run(T1);
  await pass(w, calls);
  const after = await tasks(w);
  assert.equal(after.find((t) => t.head === sha("a"))?.state, "cancelled");
  assert.equal(after.find((t) => t.head === sha("1"))?.state, "running");
  assert.ok(after.some((t) => t.head === sha("b")) && after.some((t) => t.head === sha("2")));
  const ended = calls.find((c) => c.method === "PATCH" && c.body.status === "completed");
  assert.equal(ended?.body.conclusion, "cancelled");
  assert.ok(calls.some((c) => c.method === "POST" && c.body.head_sha === sha("b")));

  // Head 1's run completes; then a third head supersedes head 2's run, since the branch had a completed run since 2 was queued.
  calls.length = 0;
  await w.db.prepare("UPDATE build_tasks SET state = 'done', ended_at = ?, results = ? WHERE head_sha = ?").run(T1, JSON.stringify([{ step: "test", exitCode: 0, durationMs: 1000, timedOut: false }]), sha("1"));
  await pass(w, calls);
  assert.ok(calls.some((c) => c.body.status === "completed" && c.body.conclusion === "success"));
  await mainHead(w, sha("3"), "2026-01-03T00:00:00Z");
  await pass(w, calls);
  assert.equal((await tasks(w)).find((t) => t.head === sha("2"))?.state, "cancelled");
});

test("CI reads count the AutoCraft CI check and leave out AutoCraft's merge check", () => {
  const node = (contexts: object[]) => ({
    number: 7, state: "OPEN", isDraft: false, headRefOid: sha("c"), mergeable: "MERGEABLE", maintainerCanModify: true,
    commits: { nodes: [{ commit: { oid: sha("c"), checkSuites: { nodes: [] }, statusCheckRollup: { contexts: { nodes: contexts } } } }] },
  });
  const merge = { __typename: "CheckRun", name: "AutoCraft merge", status: "IN_PROGRESS", conclusion: null, checkSuite: { workflowRun: null } };
  const ci = (conclusion: string) => ({ __typename: "CheckRun", name: "AutoCraft CI", status: "COMPLETED", conclusion, checkSuite: { workflowRun: null } });
  const [red] = parseChecks("app", { pr7: node([merge, ci("FAILURE")]) } as never);
  assert.deepEqual(red!.checks.map((c) => c.name), ["AutoCraft CI"]);
  assert.equal(red!.overall, "failure");
  const [green] = parseChecks("app", { pr7: node([merge, ci("SUCCESS")]) } as never);
  assert.equal(green!.overall, "success");
});

test("a fetch the tree broke, and a step that times out on every run, report a failure a CI fix reads; a networked fetch's failure does not", () => {
  const plan: TaskStep[] = [{ name: "fetch", cmd: ["true"], network: "fetch", timeoutSec: 600 }, { name: "test", cmd: ["true"], network: "none", timeoutSec: 600 }];
  const failed = (r: Partial<TaskResult> & { step: string }) => ({ state: "failed" as const, summary: null, plan, results: [{ exitCode: 1, durationMs: 1000, timedOut: false, ...r }] });
  assert.equal(finalOutput(failed({ step: "fetch", exitCode: LOCK_SOURCE_EXIT }), `${SOURCE_REFUSED}\tpackage.json\thttps://packages.example.net/x.tgz\tnot an allowed source`).conclusion, "failure");
  assert.equal(finalOutput(failed({ step: "fetch" }), "ERR_PNPM_OUTDATED_LOCKFILE Cannot install with frozen-lockfile").conclusion, "failure");
  assert.equal(finalOutput(failed({ step: "fetch" }), "ERR_PNPM_FETCH_503 Service Unavailable").conclusion, "timed_out");
  const hung = failed({ step: "test", exitCode: null, timedOut: true });
  assert.equal(finalOutput(hung, "running 12 tests").conclusion, "timed_out", "a first timeout runs again");
  assert.equal(finalOutput(hung, "running 12 tests", 2).conclusion, "failure", "a timeout after the reruns is the code's");
});

test("a node:test failure is annotated with its name without the duration, and a long run of spaces on its line is read quickly", () => {
  const plan: TaskStep[] = [{ name: "test", cmd: ["true"], network: "none", timeoutSec: 600 }];
  const failed = { state: "failed" as const, summary: null, plan, results: [{ step: "test", exitCode: 1, durationMs: 1000, timedOut: false }] };
  const out = finalOutput(failed, "test at test/a.test.ts:12:3\n✖ splits (a) and (b) (12.5ms)\n  AssertionError: boom\n");
  assert.equal(out.annotations?.length, 1);
  const [a] = out.annotations!;
  assert.equal(a!.path, "test/a.test.ts");
  assert.equal(a!.line, 12);
  assert.equal(a!.title, "splits (a) and (b)", "the duration is dropped, the name's own parentheses kept");
  assert.match(a!.message, /AssertionError: boom/);

  const start = Date.now();
  const long = finalOutput(failed, `test at test/b.test.ts:3:1\n✖ x${" ".repeat(60_000)}y (2ms)\n`);
  const took = Date.now() - start;
  assert.ok(took < 1000, `read in ${took} ms`);
  assert.ok(long.annotations?.some((x) => x.path === "test/b.test.ts" && x.line === 3), "the long line's failure is annotated");
});

test("the default branch's run that could not run runs again, a bounded number of times", async () => {
  const w = (current = await (await world()).repo());
  await mainHead(w, sha("1"), T0);
  await w.db.prepare("INSERT INTO settings (key, value) VALUES ('ci:app', 'autocraft')").run();
  let now = Date.parse(T1);
  const run = () => ciPass(w.db, { now: () => now, mint: async () => "installation-token", exec: async (): Promise<ExecResult> => ({ code: 0, stdout: JSON.stringify({ id: 7 }), stderr: "" }) });
  await run();
  let tasksMade = (await tasks(w)).length;
  for (let i = 0; i < 20; i++) {
    // Its build fails before any step; the next pass ends and posts the run, a later one may run it again.
    await w.db.prepare("UPDATE build_tasks SET state = 'failed', ended_at = ?, results = '[]' WHERE step = 'autocraft-ci' AND state = 'queued'").run(new Date(now).toISOString());
    await run();
    now += 2 * 60 * 60_000;
    await run();
    const n = (await tasks(w)).length;
    if (n === tasksMade) break;
    tasksMade = n;
  }
  assert.ok(tasksMade > 3, `it ran again (${tasksMade} builds)`);
  now += 24 * 60 * 60_000;
  await run();
  assert.equal((await tasks(w)).length, tasksMade, "past the series the head stays red");
});

test("a failed run's check text holds the failed step's end first, then the other steps, under the limit with balanced fences", () => {
  const step = (name: string, n: number, tag: string) => Array.from({ length: n }, (_, i) => `${name} ${tag} line ${i} ${"x".repeat(60)}`).join("\n") + "\n```\n";
  const t = {
    state: "failed", summary: null, plan: [{ name: "build" }, { name: "test" }], results: [
      { step: "build", exitCode: 0, durationMs: 1000 }, { step: "test", exitCode: 1, durationMs: 1000 },
    ],
  } as unknown as Parameters<typeof finalOutput>[0];
  const out = finalOutput(t, "tail", 0, [{ step: "build", text: step("build", 600, "b") }, { step: "test", text: step("test", 600, "t") }]);
  const text = out.text ?? "";
  assert.ok(text.length <= LOG_TEXT_MAX);
  assert.ok(text.includes("test t line 599"));
  assert.ok(text.includes("earlier lines left out"));
  assert.ok(text.indexOf("### test") < text.indexOf("### build"));
  assert.equal((text.match(/^```/gm) ?? []).length % 2, 0);
});

test("the live check names the step the log is on, before the build pod records its stage's results", () => {
  const plan = ["fetch deps", "build", "test"].map((name) => ({ name, cmd: ["true"], network: "none" as const, timeoutSec: 60 }));
  const t = { state: "running", plan, results: [{ step: "fetch deps", exitCode: 0, durationMs: 1000, timedOut: false }] } as unknown as Parameters<typeof liveOutput>[0];
  const out = liveOutput(t, "ok 12 - suite", "test");
  assert.equal(out.title, "Running test");
  assert.match(out.summary, /done: build/);
});

test("a parallel run's verdict follows a step that failed on its own, and every failed step is named, annotated and kept in the log", () => {
  const plan = ["check", "test"].map((name): TaskStep => ({ name, cmd: ["true"], network: "none", timeoutSec: 60, parallel: "ci" }));
  const results: TaskResult[] = [{ step: "check", exitCode: null, durationMs: 60_000, timedOut: true }, { step: "test", exitCode: 1, durationMs: 1000, timedOut: false }];
  const tail = "src/a.ts(1,1): error TS1: broken";
  const logs = [{ step: "check", text: `src/b.ts(2,2): error TS2: also broken\n${"slow\n".repeat(LOG_TEXT_MAX / 4)}src/c.ts(3,3): error TS3: last` }, { step: "test", text: tail }];
  const out = finalOutput({ state: "failed", summary: null, plan, results }, tail, 0, logs);
  assert.equal(out.conclusion, "failure", "a known failure is a verdict on the code, whatever the earlier step's timeout says");
  assert.ok(out.title.indexOf("test failed") === 0 && out.title.includes("check timed out"), out.title);
  assert.deepEqual(out.annotations?.map((a) => a.path).includes("src/c.ts"), true, "the other failed step is annotated too");
  assert.ok(out.text!.indexOf("### test") < out.text!.indexOf("### check") && out.text!.includes("error TS3"), "both failed steps' logs are shown, the verdict's first");
});

test("the steps of a parallel run show together, each with its own time, and all run while the log is on one of them", () => {
  const plan: TaskStep[] = [
    { name: "fetch deps", cmd: ["true"], network: "fetch", timeoutSec: 60 },
    ...["check", "test", "test:pg:ci"].map((name): TaskStep => ({ name, cmd: ["true"], network: "none", timeoutSec: 60, parallel: "ci" })),
  ];
  const ok = (step: string, durationMs: number): TaskResult => ({ step, exitCode: 0, durationMs, timedOut: false });
  const results = [ok("fetch deps", 11_000), ok("check", 33_000), { ...ok("test", 132_000), exitCode: 1 }, ok("test:pg:ci", 180_000)];
  const report = (of: TaskResult[]) => finalOutput({ state: "failed", summary: null, plan, results: of }, "not ok 1");
  const out = report(results);
  const lines = out.summary.split("\n");
  const group = lines.findIndex((l) => /^- .*same time/.test(l));
  assert.ok(group > lines.findIndex((l) => l.startsWith("- fetch deps")), "the run is one item after the step before it");
  for (const step of ["check", "test", "test:pg:ci"]) {
    const at = lines.findIndex((l) => l.trimStart().startsWith(`- ${step}:`));
    assert.ok(at > group && /^\s+- /.test(lines[at]!), `${step} is under the run`);
    const longer = report(results.map((r) => (r.step === step ? { ...r, durationMs: r.durationMs * 2 } : r))).summary.split("\n");
    assert.deepEqual(longer.flatMap((l, i) => (l === lines[i] ? [] : [i])), [at], `${step}'s line, and only it, follows its time`);
  }
  assert.equal(out.title, "test failed");

  const live = liveOutput({ state: "running", plan, results: results.slice(0, 1) } as unknown as Parameters<typeof liveOutput>[0], "ok 3 - suite", "test");
  for (const step of ["check", "test", "test:pg:ci"]) {
    assert.ok(live.summary.includes(`running: ${step}`), `${step} runs`);
    assert.ok(live.title.includes(step));
  }
  assert.ok(!/done: (check|test)/.test(live.summary), "no step of the run is done before its result");
});

test("a merge train car's run starts first and past the repo's cap of runs going at once", async () => {
  const w = (current = await (await world()).repo());
  await w.db.prepare("INSERT INTO settings (key, value) VALUES ('ci:app', 'autocraft')").run();
  for (let n = 1; n <= ACTIVE_MAX + 2; n++) await w.pr(n, { head: `${n}`.padStart(40, "a") });
  await w.db.prepare("UPDATE items SET base_ref = 'main' WHERE repo = 'app'").run();
  // The newest PR is the integration PR of a car.
  const car = ACTIVE_MAX + 2;
  const [c] = await openBurst(w.db, [{ repo: "app", base: sha("0"), tip: `${car}`.padStart(40, "a"), below: null, root: sha("0"), members: [{ number: 1, head: sha("1"), resolved: false }] }], T0, "t");
  await w.db.prepare("UPDATE merge_batches SET pr_number = ?, pr_url = 'https://github.invalid/pr' WHERE id = ?").run(car, c!.id);
  await pass(w, []);
  const started = (await tasks(w)).map((t) => t.number);
  assert.ok(started.includes(car), "the car's run has a build");
  assert.ok(!started.includes(car - 1), "an older PR run waits for room");
});

test("a build whose toolchain image lacks packages runs no step and says which, without AutoCraft's image reference", () => {
  const image = "registry.internal.example/rust-stable@sha256:" + "1".repeat(64);
  const summary = packagesMissingText({ toolchain: "rust-stable", image, packages: ["ffmpeg"] });
  const out = finalOutput({ state: "failed", summary, plan: [{ name: "test", cmd: ["true"], network: "none", timeoutSec: 600 }], results: [] }, "");
  assert.equal(out.conclusion, "timed_out");
  assert.ok(out.summary.includes("ffmpeg") && !out.summary.includes(image), out.summary);
});
