// The item session (design 3.1) driven by a stubbed runner: a pushing try whose first change the gate refuses goes back to the
// same harness session as a follow-up and is pushed on the second; the next pushing task resumes that session and reseeds its
// workspace at the new head; a read-only review runs in a session and workspace of its own that end with it, and one that reports a
// push never reaches the change or the gate; a task cancelled between turns stops before its next turn. An issue's task gets no
// PR diff; a delta review of commits that leave the PR's own diff as it was ends accepted before any model turn; a lint step the
// change made fail goes back to the model as a finding, and so does cargo's stderr when it stopped before building (no clippy
// output); a lint task that ran no step, or returned neither clippy artifact, is infra. A review's discussion
// leaves out ours, bots' and resolved threads and keeps maintainers' words first; its prompt says who approved and settled the
// item, it gets the default branch's rules (placed again before each turn) and the reference tools, and a report that would post
// a leak gets one fix turn, after which what is left is removed; a conflict names a listed owner statement.
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { test } from "node:test";
import { storeArtifact, tempPath } from "../src/build/artifacts.ts";
import { createEnv, hello } from "../src/build/envs.ts";
import { appendLog, claim, createTask, finishTask } from "../src/build/tasks.ts";
import { packagesMissingText } from "../src/build/pods.ts";
import { loadTasks } from "../src/data/build/index.ts";
import { readBuildTest } from "../src/task/build-check.ts";
import { sessionsOf } from "../src/data/task/sessions.ts";
import { insertRun, insertTask, moveTask } from "../src/data/task/index.ts";
import { saveSettings } from "../src/data/control/settings.ts";
import type { GateInput, GateResult, KindModule, SessionReport, Task, TaskRun } from "../src/task/contract.ts";
import { CLIPPY_ERR_ARTIFACT, lintPlan, readLint } from "../src/task/lint/index.ts";
import { reviewBeforeRun, type ReviewContextDeps } from "../src/task/review/context.ts";
import { fitDiscussion, liveEntries, type LivePr, type Writers } from "../src/task/review/discussion.ts";
import { reviewKind } from "../src/task/kinds/review.ts";
import { DEPENDENCY_FETCH_DOWN, logsFirst, runTask, sessionDeps, sessionInput, sessionFor, TaskStoppedError, WORKSPACE_STOPPED, type SessionDeps, type TurnRequest } from "../src/task/session.ts";
import type { InputFile, Seed, WorkspaceDeps } from "../src/task/workspace.ts";
import { putRepos } from "./helpers/repos.ts";
import { testDatabase } from "./test-db.ts";

const item = { repo: "demo", number: 7 };
const HEAD1 = "1".repeat(40), HEAD2 = "2".repeat(40), PUSHED = "3".repeat(40);

const task = (id: number, o: Partial<Task>): Task => ({
  id, item, kind: "fix", scope: null, pushes: true, instruction: null, trigger: { parts: [1] }, requestedBy: null, headAtStart: HEAD1,
  state: "running", outcome: null, result: null, pushedHead: null, tries: 0, infraFailures: 0, notBefore: null, sessionId: null,
  createdAt: "2026-01-01T00:00:00Z", endedAt: null, ...o,
});
const run = (id: number, taskId: number): TaskRun => ({
  id, taskId, try: 1, runner: { login: "maintainer", helper: null }, callId: null, workspaceId: null, claimedAt: "2026-01-01T00:00:00Z",
  endedAt: null, end: null, gate: [], turns: 0, cost: 0, transcript: null,
});

const kind = (k: KindModule["kind"]): KindModule => ({
  kind: k,
  seed: () => ({ at: "head", ref: null }),
  prompt: (input) => `task ${input.task.id}: ${input.ciLogs.map((l) => l.path).join(",")}`,
  scopeSentence: () => "Fixes parts 1 and nothing else.",
  end: (_t, r) => r.outcome === "failed" ? { end: "outcome", outcome: "failed", why: r.summary }
    : { end: "outcome", outcome: r.outcome, result: { summary: r.summary, ...(r.findings && { findings: r.findings }) } },
});

test("a stubbed runner drives a pushing turn through a gate refusal, a resumed task, and a read-only review", async () => {
  const t = await testDatabase();
  const db = await t.open({ app: true });
  let wsN = 0;
  const seeds: { session: number; seed: Seed }[] = [], placed: InputFile[] = [], released: string[] = [];
  let reads = 0;
  const workspace: WorkspaceDeps = {
    async workspaceFor(_db, s, seed) {
      seeds.push({ session: s.id, seed });
      return { id: s.workspaceId ?? String(++wsN), repo: s.item.repo, head: seed.ref! };
    },
    async placeInputs(_db, _ws, _input, files) { placed.push(...files); },
    async readChange(_db, _ws, base) {
      reads++;
      return { commit: `c${base.slice(1)}`, diff: [{ path: "src/lib.rs", status: "modified", patch: "diff --git a/src/lib.rs b/src/lib.rs\n" }] };
    },
    async releaseWorkspace(_db, ws) { released.push(ws.id); },
  };
  const turns: TurnRequest[] = [];
  const replies: SessionReport[] = [];
  let call = 0;
  const gates: GateInput[] = [];
  let refuse = 1;
  const cancelled = new Set<number>();
  let cancelAfterTurn: number | null = null;
  const deps: SessionDeps = {
    async turn(o) {
      turns.push(o);
      if (cancelAfterTurn === o.task.id) cancelled.add(o.task.id);
      return { callId: String(++call), report: replies.shift()!, cost: 0.5 };
    },
    workspace,
    async gate(_db, input): Promise<GateResult> {
      gates.push(input);
      if (refuse-- > 0) return { pass: false, step: "mechanical", problems: [{ step: "mechanical", code: "test-deleted", path: "tests/a.rs", detail: "a test was deleted" }] };
      return { pass: true, head: PUSHED, steps: [] };
    },
    recordGate: async () => {},
    taskState: async (_db, id) => (cancelled.has(id) ? "cancelled" : "running"),
    inputs: {
      item: async () => ({ title: "Crash on empty input", body: "", comments: [] }),
      parts: async () => [],
      question: async () => null,
      prDiff: async () => ({ ok: true, text: "diff --git a/src/lib.rs b/src/lib.rs\n" }),
      ciLogs: async () => [{ check: "test (ubuntu)", text: "thread panicked" }],
      ownerStatements: async () => [],
      quiet: async () => false,
    },
  };

  // A pushing try: the first change is refused, the follow-up goes to the same harness session and passes.
  replies.push({ outcome: "pushed", summary: "Fix the crash" }, { outcome: "pushed", summary: "Fix the crash, test kept" });
  const first = await runTask(db, task(1, {}), run(1, 1), kind("fix"), deps);
  assert.equal(first.end === "outcome" && first.outcome, "pushed");
  assert.equal(first.end === "outcome" && first.outcome === "pushed" && first.pushedHead, PUSHED);
  assert.equal(turns.length, 2);
  assert.equal(turns[0]!.readOnly, false);
  assert.equal(turns[1]!.resume, "1", "the follow-up continues the first turn's harness session");
  assert.match(turns[1]!.prompt, /tests\/a\.rs.*a test was deleted/, "the follow-up names the refused problem");
  assert.ok(placed.some((f) => f.path.startsWith("/work/inputs/") && turns[0]!.prompt.includes(f.path)), "the CI log is a file in the pod the task names");
  assert.ok(gates.every((g) => g.base === HEAD1), "the gate's lease is the head the task started from");

  // The next pushing task resumes the live session and reseeds its workspace at the new head.
  replies.push({ outcome: "pushed", summary: "Fix part 2" });
  const second = await runTask(db, task(2, { headAtStart: HEAD2, trigger: { parts: [2] } }), run(2, 2), kind("fix"), deps);
  assert.equal(second.end === "outcome" && second.outcome, "pushed");
  assert.equal(turns[2]!.resume, "2", "a new task continues the session's last call");
  assert.equal(seeds[1]!.session, seeds[0]!.session, "one pushing session serves both tasks");
  assert.equal(seeds[1]!.seed.ref, HEAD2);

  // A read-only review: its own session, no resume, ended with its workspace afterwards.
  replies.push({ outcome: "replied", summary: "No blocking problem", findings: [{ title: "Name", detail: "rename x", blocking: false }] });
  const review = await runTask(db, task(3, { kind: "review", scope: "full", pushes: false, headAtStart: HEAD2, trigger: {} }), run(3, 3), kind("review"), deps);
  assert.equal(review.end === "outcome" && review.outcome, "replied");
  assert.equal(review.end === "outcome" && review.outcome === "replied" && review.result.findings?.length, 1);
  const last = turns.at(-1)!;
  assert.equal(last.readOnly, true);
  assert.equal(last.resume, null);
  assert.notEqual(last.session.id, turns[0]!.session.id, "the review does not share the pushing session");
  assert.equal(gates.length, 3, "a read-only task never reaches the gate");

  const sessions = await sessionsOf(db, item);
  const push = sessions.find((s) => s.form === "push")!, ro = sessions.find((s) => s.form === "read-only")!;
  assert.equal(push.state, "live");
  assert.equal(push.turns, 3);
  assert.equal(ro.state, "ended");
  assert.deepEqual(released, [ro.workspaceId ?? last.workspace.id], "only the review's workspace is released");

  // A read-only task that reports a push fails without reading a change or reaching the gate.
  const readsBefore = reads;
  replies.push({ outcome: "pushed", summary: "Renamed x" });
  const roPush = await runTask(db, task(4, { kind: "review", scope: "full", pushes: false, headAtStart: HEAD2, trigger: {} }), run(4, 4), kind("review"), deps);
  assert.equal(roPush.end === "outcome" && roPush.outcome, "failed");
  assert.equal(gates.length, 3, "a read-only push report never reaches the gate");
  assert.equal(reads, readsBefore, "a read-only push report never reads a change");

  // A pushing task cancelled while its turn ran stops before the gate: no outcome, no try.
  const turnsBefore = turns.length;
  cancelAfterTurn = 5;
  replies.push({ outcome: "pushed", summary: "Fix part 3" });
  await assert.rejects(runTask(db, task(5, { headAtStart: HEAD2, trigger: { parts: [3] } }), run(5, 5), kind("fix"), deps), TaskStoppedError);
  assert.equal(turns.length, turnsBefore + 1, "no further turn is sent");
  assert.equal(gates.length, 3, "a cancelled task never reaches the gate");

  await t.close();
});

test("an issue's task gets no PR diff, a CI fix whose failure logs are not served yet runs no model, and a delta review of an unchanged own diff ends accepted before any turn", async () => {
  const t = await testDatabase();
  const db = await t.open({ app: true });
  const inputs = {
    item: async () => ({ title: "Crash", body: "", comments: [] }), parts: async () => [], question: async () => null,
    ciLogs: async () => [], ownerStatements: async () => [], quiet: async () => false, isPr: async () => false,
    prDiff: async (): Promise<null> => { throw new Error("an issue has no PR diff"); },
  };
  const session = await sessionFor(db, item, "read-only", "2026-01-01T00:00:00Z");
  // An issue review and a do task on an issue both start at the default branch head.
  for (const o of [{ kind: "review", scope: "issue", pushes: false }, { kind: "do", scope: "read-only", pushes: false }] as const) {
    const { input, files } = await sessionInput(db, task(10, { ...o, trigger: {} }), session, { run: run(10, 10), inputs });
    assert.equal(input.diff, null);
    assert.equal(files.length, 0);
  }
  // No failing check's log served yet: the run ends on the github layer before any seed or pod, which reads them again. One
  // readable log, or a log that is gone (no `notYet`), goes to the model as before, read once.
  const fix = task(12, { kind: "ci-fix", scope: null, pushes: true, trigger: { failingChecks: ["gate (windows)", "gate (linux)"] } });
  const placeholder = (check: string, notYet: boolean) => ({ check, text: "(no failed step's log could be read)\n", ...(notYet && { notYet: true as const }) });
  type Logs = { check: string; text: string; notYet?: true; unread?: true }[];
  const first = (logs: Logs) => logsFirst(db, fix, { turn: async () => { throw new Error("no turn"); }, inputs: { ...inputs, ciLogs: async () => logs } });
  const later = await first([placeholder("gate (windows)", true), placeholder("gate (linux)", true)]);
  assert.ok("end" in later && later.end.end === "infra" && later.end.layer === "github");
  // One log not served yet beside one that is gone waits too: a later read may find it.
  const mixed = await first([{ ...placeholder("gate (windows)", true), unread: true }, { ...placeholder("gate (linux)", false), unread: true }]);
  assert.ok("end" in mixed && mixed.end.end === "infra" && mixed.end.layer === "github");
  for (const logs of [[placeholder("gate (windows)", true), { check: "gate (linux)", text: "error[E0308]" }], [placeholder("gate (windows)", false)]] as Logs[]) {
    const goes = await first(logs);
    assert.ok("deps" in goes && (await goes.deps.inputs!.ciLogs!(db, fix)).length === logs.length);
  }

  const diff = (line: string) => `diff --git a/src/lib.rs b/src/lib.rs\n--- a/src/lib.rs\n+++ b/src/lib.rs\n@@ -1 +1 @@\n-x\n+${line}\n`;
  let after = diff("y");
  const deps: ReviewContextDeps = {
    ownDiffs: async () => ({ ok: true, before: diff("y").replace("@@ -1 +1 @@", "@@ -4 +4 @@"), after }),
    merged: async () => ({ ok: false, tooLarge: false, error: "unused" }),
    prDiff: async () => ({ ok: true, text: after }),
    upstreams: async () => [],
    baseRef: async () => "main",
  };
  const delta = task(11, { kind: "review", scope: "delta", pushes: false, headAtStart: HEAD2, trigger: { from: HEAD1 } });
  const same = await reviewBeforeRun(db, delta, deps);
  assert.ok("end" in same && same.end.end === "outcome" && same.end.outcome === "replied" && same.end.result?.accepted === true, "a merge of main that moved the PR's lines is accepted without a turn");
  after = diff("z");
  assert.ok("task" in await reviewBeforeRun(db, delta, deps), "a changed own diff goes to the model");
  await t.close();
});

test("a lint step the change made fail, or cargo stopping before it built, is a finding for the model; a fetch the change did not break and a task that ran no step are infra", async () => {
  const t = await testDatabase();
  const db = await t.open({ app: true });
  await db.run(db.k.insertInto("tracked_repos").values([{ name: "demo", pipeline: 1 }]));
  await putRepos(db, [{ name: "demo", visibility: "public" }]);
  const env = "lint-env";
  await createEnv(db, { id: env, label: env, kind: "local-sandbox", slots: 2 }, "op");
  await hello(db, env, { version: "1.0", capabilities: { os: "linux", arch: "x86_64", cpus: 8, memGb: 32, diskGb: 200, display: false, gpu: false, toolchains: ["rust-stable"] }, slots: 8 });
  const lintTask = async (patch?: string) => {
    const id = await createTask(db, { step: "gate-lint", repo: "demo", number: 7, headSha: HEAD1, baseSha: HEAD2, requires: { os: "linux", toolchains: ["rust-stable"] }, plan: lintPlan(["src/lib.rs"])!, ...(patch && { patch }) });
    await claim(db, env, 1);
    return id;
  };
  const failFetch = async (id: number, log: string) => {
    await appendLog(db, env, id, "fetch deps", log);
    await finishTask(db, env, id, { results: [{ step: "fetch deps", exitCode: 101, durationMs: 5, timedOut: false }], summary: "fetch deps failed" });
  };
  const STALE = "error: the lock file needs to be updated but --locked was passed\n";
  const manifest = "diff --git a/Cargo.toml b/Cargo.toml\n--- a/Cargo.toml\n+++ b/Cargo.toml\n@@ -1 +1,2 @@\n [dependencies]\n+serde = \"1\"\n";
  const stale = await lintTask(manifest);
  await failFetch(stale, STALE);
  const r = await readLint(db, stale);
  assert.equal(r.kind, "result");
  assert.ok(r.kind === "result" && r.findings.some((f) => /lock file needs to be updated/.test(f.rendered)), "the step's output reaches the model");

  const source = "diff --git a/src/lib.rs b/src/lib.rs\n--- a/src/lib.rs\n+++ b/src/lib.rs\n@@ -1 +1 @@\n-fn a() {}\n+fn b() {}\n";
  const unreachable = await lintTask(source);
  await failFetch(unreachable, "error: failed to download from `https://index.crates.io/config.json`\n");
  const u = await readLint(db, unreachable);
  assert.ok(u.kind === "infra-failed" && u.infra === "network", "an unreachable registry is no finding for the model");
  const staleOnBase = await lintTask(source);
  await failFetch(staleOnBase, STALE);
  const onBase = await readLint(db, staleOnBase);
  assert.equal(onBase.kind, "infra-failed", "a lock file the change did not touch is not the change's failure");
  assert.ok(onBase.kind === "infra-failed" && onBase.staleLock === true, "a lock file stale at the base is marked as such");
  assert.notEqual(onBase.kind === "infra-failed" ? onBase.infra : undefined, "network", "a lock file stale at the base is no network failure to retry");

  const lost = await lintTask();
  await finishTask(db, env, lost, { results: [], summary: "the pod was evicted", failed: true });
  assert.equal((await readLint(db, lost)).kind, "infra-failed");
  const plain = await readLint(db, lost);
  assert.ok(plain.kind === "infra-failed" && plain.packages === undefined, "a lost pod names no missing packages");

  // The toolchain image lacks packages the gate installs: both readers name the toolchain, the image and the packages, also for
  // the longest image reference and more names than the summary holds.
  const image = `registry.example/${"r".repeat(200)}@sha256:${"1".repeat(64)}`;
  const names = Array.from({ length: 40 }, (_, i) => `libmissing${i}-dev`);
  const lacking = await lintTask();
  await finishTask(db, env, lacking, { results: [], summary: packagesMissingText({ toolchain: "rust-stable", image, packages: ["ffmpeg", ...names] }), failed: true });
  const p = await readLint(db, lacking);
  assert.ok(p.kind === "infra-failed" && p.packages?.toolchain === "rust-stable" && p.packages.image === image, JSON.stringify(p));
  assert.ok(p.packages.packages.includes("ffmpeg") && p.packages.packages.every((n) => n === "ffmpeg" || names.includes(n)), JSON.stringify(p.packages));
  assert.equal(p.packages.packages.length + (p.packages.more ?? 0), names.length + 1, "the names not listed are counted: " + JSON.stringify(p.packages));
  assert.ok((p.packages.more ?? 0) > 0, "this image leaves room for fewer than all the names");
  const built = await readBuildTest(db, (await loadTasks(db, [lacking])).get(lacking)!);
  assert.ok(built.kind === "lost" && built.packages?.image === image && built.packages.packages.includes("ffmpeg") && built.packages.more === p.packages.more, JSON.stringify(built));

  // Cargo stopped before it built anything: clippy.txt was empty and not stored, and its stderr is the change's finding.
  const allPassed = [{ step: "fetch deps", exitCode: 0, durationMs: 5, timedOut: false }, { step: "format", exitCode: 0, durationMs: 5, timedOut: false }, { step: "clippy", exitCode: 0, durationMs: 5, timedOut: false }];
  const onlyStderr = async (stderr: string) => {
    const id = await lintTask(source);
    const tmp = await tempPath(id);
    writeFileSync(tmp, stderr);
    await storeArtifact(db, id, CLIPPY_ERR_ARTIFACT, tmp);
    await finishTask(db, env, id, { results: allPassed, summary: "done" });
    return readLint(db, id);
  };
  const MANIFEST_ERROR = "error: failed to parse manifest at `/src/Cargo.toml`\n\nCaused by:\n  duplicate key `serde` in table `dependencies`\n";
  const broken = await onlyStderr(MANIFEST_ERROR);
  assert.equal(broken.kind, "result", "cargo's own error goes to the model");
  assert.ok(broken.kind === "result" && broken.findings.length === 1 && broken.findings[0]!.file === "" && broken.findings[0]!.rendered === MANIFEST_ERROR.trim() && !broken.findings[0]!.message.includes("step"), "one finding carries cargo's stderr as it is, not a failed step's log");
  const dropped = await onlyStderr("    Checking demo v0.1.0 (/src)\n    Finished `dev` profile [unoptimized + debuginfo] target(s) in 3.10s\n");
  assert.equal(dropped.kind, "infra-failed", "a clippy output lost after cargo finished is not the change's failure");
  const coloured = await onlyStderr("\u001b[1m\u001b[32m    Finished\u001b[0m `dev` profile [unoptimized + debuginfo] target(s) in 3.10s\n");
  assert.equal(coloured.kind, "infra-failed", "cargo's coloured Finished line counts too");
  const failedBuild = await onlyStderr("    Checking demo v0.1.0 (/src)\nerror: could not compile `demo` (lib) due to 3 previous errors\n");
  assert.equal(failedBuild.kind, "infra-failed", "a clippy output lost after a failed build has no diagnostics to report");
  const nothing = await lintTask(source);
  await finishTask(db, env, nothing, { results: allPassed, summary: "done" });
  assert.equal((await readLint(db, nothing)).kind, "infra-failed", "a task that returned neither clippy artifact is infra");
  await t.close();
});

test("a review reads the discussion maintainers first, gets the default branch's rules and what a person settled, and its posted text is linted with one fix turn", async () => {
  // The discussion: our own post, bots and resolved threads are left out; a maintainer's reply ranks a thread; a flood of long
  // comments does not push out a maintainer's earlier word.
  const at = (h: number) => new Date(Date.UTC(2026, 0, 1, h)).toISOString();
  const w: Writers = { own: (l) => l === "autocraft-bot", itemAuthor: "alice", staff: new Set(["dana"]) };
  const pr: LivePr = {
    comments: { nodes: [
      { author: { login: "autocraft-bot" }, createdAt: at(0), body: "our own review" },
      { author: { login: "coderabbitai", __typename: "Bot" }, createdAt: at(0), body: "walkthrough" },
      { author: { login: "renovate[bot]" }, createdAt: at(0), body: "update" },
      { author: { login: "bob" }, authorAssociation: "NONE", createdAt: at(1), body: "@coderabbitai resume" },
      { author: { login: "mira" }, authorAssociation: "MEMBER", createdAt: at(1), body: "Please keep the old flag working." },
      ...Array.from({ length: 40 }, (_, i) => ({ author: { login: `u${i}` }, authorAssociation: "NONE", createdAt: at(2 + i), body: "y".repeat(1900) })),
    ] },
    reviews: { nodes: [{ author: { login: "dana" }, authorAssociation: "NONE", createdAt: at(1), body: "The parser change needs a test.", state: "CHANGES_REQUESTED" }] },
    reviewThreads: { nodes: [
      { isResolved: true, path: "src/a.rs", line: 1, head: { nodes: [{ id: "t1", author: { login: "bob" }, createdAt: at(1), body: "resolved one" }] } },
      { isResolved: false, isOutdated: true, path: "src/lib.rs", line: null, originalLine: 12, head: { nodes: [{ id: "t2", author: { login: "bob" }, authorAssociation: "CONTRIBUTOR", createdAt: at(1), body: "off by one here" }] },
        tail: { nodes: [{ id: "t2", author: { login: "bob" }, body: "off by one here" }, { id: "t3", author: { login: "mira" }, authorAssociation: "MEMBER", body: "agreed" }] } },
    ] },
  };
  const entries = liveEntries(pr, w);
  assert.ok(!entries.some((e) => ["autocraft-bot", "coderabbitai", "renovate[bot]"].includes(e.author) || /resume|resolved one/.test(e.body)), "ours, bots, bot commands and resolved threads are left out");
  const thread = entries.find((e) => e.kind === "thread")!;
  assert.ok(thread.path === "src/lib.rs" && thread.line === 12 && thread.outdated && thread.maintainer && thread.replies?.length === 1, "a thread keeps its place, outdatedness and replies, and a maintainer's reply ranks it");
  assert.ok(entries.find((e) => e.author === "dana")?.maintainer, "a dashboard maintainer counts as one");
  const fitted = fitDiscussion(entries);
  assert.ok(fitted.length < entries.length && fitted.at(-1)!.kind === "note", "what does not fit is named");
  assert.ok(fitted.some((e) => e.author === "mira" && e.kind === undefined) && fitted.some((e) => e.author === "dana"), "maintainers' words are kept first");

  const t = await testDatabase();
  const db = await t.open({ app: true });
  const placed: InputFile[][] = [];
  const turns: TurnRequest[] = [];
  const replies: SessionReport[] = [
    { outcome: "replied", summary: "Per /work/inputs/repo-docs/AGENTS.txt tabs are required.", findings: [{ title: "Tabs", detail: "use tabs", blocking: false, file: "src/lib.rs", line: 3 }], recommendation: { text: "Merge it.", commands: "merge" }, conflicts: [{ statement: 1, reason: "adds a second config format" }, { statement: 9, reason: "names no listed statement" }] } as unknown as SessionReport,
    { outcome: "replied", summary: "Tabs are what the project's rules ask for.", findings: [{ title: "Tabs", detail: "as AGENTS.txt says", blocking: false, file: "src/lib.rs", line: 3 }], recommendation: { text: "Merge it.", commands: "merge" }, conflicts: [{ statement: 1, reason: "adds a second config format" }] } as unknown as SessionReport,
  ];
  let call = 0;
  const deps: SessionDeps = {
    async turn(o) { turns.push(o); return { callId: String(++call), report: replies.shift()!, cost: 0 }; },
    workspace: {
      workspaceFor: async (_db, s, seed) => ({ id: `ws${s.id}`, repo: s.item.repo, head: seed.ref! }),
      async placeInputs(_db, _ws, _input, files) { placed.push(files); },
      readChange: async () => null,
      releaseWorkspace: async () => {},
    },
    taskState: async () => "running",
    inputs: {
      item: async () => ({ title: "Add YAML config", body: "", comments: fitted }), parts: async () => [], question: async () => null,
      isPr: async () => true, prDiff: async () => ({ ok: true, text: "diff --git a/src/lib.rs b/src/lib.rs\n" }), ciLogs: async () => [], quiet: async () => false,
      ownerStatements: async () => ["demo#3 (2026-01-01): We will not add a second config format."],
      standing: async () => ({ goal: "merge", started: null, approved: { login: "mira", at: at(1), via: "github" } }),
      repoDocs: async () => [{ name: "AGENTS.txt", text: "Use tabs." }],
      reference: async () => true,
    },
  };
  const end = await runTask(db, task(20, { kind: "review", scope: "full", pushes: false, headAtStart: HEAD1, trigger: {} }), run(20, 20), reviewKind, deps);
  const first = turns[0]!;
  assert.match(first.prompt, /mira approved this item for merge/);
  assert.match(first.prompt, /settled that this change belongs in the project/);
  assert.match(first.prompt, /reference_search/);
  assert.match(first.prompt, /comment by mira \(maintainer\)/);
  assert.match(first.prompt, /1\. demo#3/);
  assert.equal(first.reference, true, "the review's calls get the reference tools");
  const docs = placed.map((files) => files.filter((f) => f.path === "/work/inputs/repo-docs/AGENTS.txt").length);
  assert.ok(docs[0] === 1 && docs.length === 2 && docs[1] === 1, "the default branch's rules are placed, and written again before the next turn");
  assert.equal(turns.length, 2);
  assert.match(turns[1]!.prompt, /cannot be posted[\s\S]*summary/, "the leak goes back to the session as one fix turn");
  assert.ok(end.end === "outcome" && end.outcome === "replied");
  const result = end.end === "outcome" ? end.result! : null;
  assert.equal(result?.summary, "Tabs are what the project's rules ask for.");
  assert.equal(result?.findings?.[0]?.detail, "", "what the fix turn left is not posted");
  assert.doesNotMatch(result?.reply ?? "", /AGENTS\.txt|repo-docs/);
  assert.deepEqual(result?.conflicts?.map((c) => c.statement), ["demo#3 (2026-01-01): We will not add a second config format."], "a conflict names a listed statement");
  await t.close();
});

test("a failed session ends on a stopped workspace's layer, else on the layer of its last infra-failed fetch_dependencies call, up to each one's cap", async () => {
  const t = await testDatabase();
  const db = await t.open({ app: true });
  const at = new Date().toISOString();
  const wsId = Number((await db.get(db.k.insertInto("workspaces").values({ repo: "demo", base_sha: HEAD1, env_id: "k", state: "ready", state_at: at, created_at: at, updated_at: at }).returning("id")))!.id);
  type Call = { tool: string; result: object };
  /** The fetch_dependencies calls `fetches` (their stored results), then a successful read. */
  const fetchesThenRead = (fetches: object[]): Call[] => [...fetches.map((result) => ({ tool: "fetch_dependencies", result })), { tool: "read", result: { text: "fn main() {}" } }];
  /** A model call whose session made the tool calls `calls`, in order. */
  const modelCall = async (calls: Call[]): Promise<string> => {
    const call = Number((await db.get(db.k.insertInto("remote_calls").values({
      step: "fix", stage: 1, prompt_id: "task.fix", prompt_version: "1", tier: "top", effort: "medium", asked_model: "opus", bundle: "{}", state: "done",
      since: Date.now() - 1000, seen_at: Date.now(), max_attempts: 1, timeout_ms: 60_000,
    }).returning("id")))!.id);
    const agentRun = Number((await db.get(db.k.insertInto("agent_runs").values({
      step: "fix", stage: 1, prompt_id: "task.fix", prompt_version: "1", provider: "remote", model: "opus", state: "done", started_at: at, call_id: call,
    }).returning("id")))!.id);
    const row = (tool: string, result: object) => ({ workspace_id: wsId, run_id: agentRun, tool, args: "{}", state: "done", result: JSON.stringify(result), created_at: new Date().toISOString() });
    await db.run(db.k.insertInto("workspace_calls").values(calls.map((c) => row(c.tool, c.result))));
    return String(call);
  };
  const runWith = async (id: number, calls: Call[]) => {
    const callId = await modelCall(calls);
    const deps: SessionDeps = {
      turn: async () => ({ callId, report: { outcome: "failed", summary: "Cargo.lock could not be updated" }, cost: 0 }),
      workspace: {
        workspaceFor: async (_db, s, seed) => ({ id: String(wsId), repo: s.item.repo, head: seed.ref! }),
        placeInputs: async () => {},
        readChange: async () => null,
        releaseWorkspace: async () => {},
      },
      taskState: async () => "running",
      inputs: {
        item: async () => ({ title: "Bump craft-libs", body: "", comments: [] }), parts: async () => [], question: async () => null,
        prDiff: async () => ({ ok: true, text: "" }), ciLogs: async () => [], ownerStatements: async () => [], quiet: async () => false,
      },
    };
    return await runTask(db, task(id, { kind: "do", scope: "read-only", pushes: false, trigger: {} }), run(id, id), kind("do"), deps);
  };

  const mirror = { text: "failed: the crate mirror did not accept connections within 30 s", isError: true, infra: true, layer: "network" };
  const down = await runWith(30, fetchesThenRead([mirror]));
  assert.ok(down.end === "infra" && down.layer === "network", JSON.stringify(down));
  assert.ok(down.end === "infra" && down.error.startsWith(DEPENDENCY_FETCH_DOWN) && down.error.includes("crate mirror"), "the error names the fetch's failure");

  const cargo = { text: "failed: cargo fetch exited 101 after 3 s\nerror: no matching package named `craft-lib`", isError: true };
  const work = await runWith(31, fetchesThenRead([cargo]));
  assert.ok(work.end === "outcome" && work.outcome === "failed", "cargo refusing the change is the work's failure");
  const fetchedLater = await runWith(32, fetchesThenRead([mirror, { text: "cargo fetch finished in 3 s through the crate mirror." }]));
  assert.ok(fetchedLater.end === "outcome" && fetchedLater.outcome === "failed", "a later fetch that worked leaves the failure the work's");

  // Three infra fetch rows in a row are the mirror's failure, not the workspace having stopped.
  const three = await runWith(33, fetchesThenRead([mirror, mirror, mirror]));
  assert.ok(three.end === "infra" && three.layer === "network" && three.error.startsWith(DEPENDENCY_FETCH_DOWN), JSON.stringify(three));

  // Past the cap of earlier ends for the task, the run ends with the outcome the session reported.
  const tried = new Date().toISOString();
  const fetchEnd = { layer: "network", error: `${DEPENDENCY_FETCH_DOWN}: the crate mirror did not accept connections` };
  const stopEnd = { layer: "workspace", error: `${WORKSPACE_STOPPED}: its last 3 tool calls failed` };
  /** Task `id` with two earlier runs of each end in `ends`, which is that end's cap. */
  const cappedTask = async (id: number, ...ends: (typeof fetchEnd)[]): Promise<void> => {
    await db.run(db.k.insertInto("tasks").values({ id, repo: "demo", number: 7, kind: "do", scope: "read-only", state: "running", created_at: tried }));
    for (const end of ends.flatMap((e) => [e, e])) {
      await db.run(db.k.insertInto("task_runs").values({
        task_id: id, try: 1, runner_login: "maintainer", claimed_at: tried, ended_at: tried, end_kind: "infra", ...end, turns: 1, cost: 0,
      }));
    }
  };
  await cappedTask(34, fetchEnd);
  const capped = await runWith(34, fetchesThenRead([mirror, mirror, mirror]));
  assert.ok(capped.end === "outcome" && capped.outcome === "failed", JSON.stringify(capped));

  // A workspace that stopped after a fetch the mirror refused ends on the workspace's layer, under and past the fetch's cap.
  const pod = { tool: "shell", result: { text: "failed: workspace 3: its pod is not running", isError: true, infra: true } };
  const stoppedAfterFetch = [{ tool: "fetch_dependencies", result: mirror }, pod, pod, pod];
  const stopped = await runWith(35, stoppedAfterFetch);
  assert.ok(stopped.end === "infra" && stopped.layer === "workspace" && stopped.error.startsWith(WORKSPACE_STOPPED), JSON.stringify(stopped));
  await cappedTask(36, fetchEnd);
  const stoppedCapped = await runWith(36, stoppedAfterFetch);
  assert.ok(stoppedCapped.end === "infra" && stoppedCapped.layer === "workspace" && stoppedCapped.error.startsWith(WORKSPACE_STOPPED), JSON.stringify(stoppedCapped));

  // Past the stop's cap the fetch's end still applies, until its own cap is reached too.
  await cappedTask(37, stopEnd);
  const pastStops = await runWith(37, stoppedAfterFetch);
  assert.ok(pastStops.end === "infra" && pastStops.layer === "network" && pastStops.error.startsWith(DEPENDENCY_FETCH_DOWN), JSON.stringify(pastStops));
  await cappedTask(38, stopEnd, fetchEnd);
  const pastBoth = await runWith(38, stoppedAfterFetch);
  assert.ok(pastBoth.end === "outcome" && pastBoth.outcome === "failed", JSON.stringify(pastBoth));
  await t.close();
});

test("a session that fails after its last tool calls' execs never started waits on the workspace layer, whose check runs an exec", async () => {
  const t = await testDatabase();
  const db = await t.open({ app: true });
  const at = new Date().toISOString();
  const wsId = Number((await db.get(db.k.insertInto("workspaces").values({ repo: "demo", base_sha: HEAD1, env_id: "k", state: "ready", state_at: at, created_at: at, updated_at: at }).returning("id")))!.id);
  const call = Number((await db.get(db.k.insertInto("remote_calls").values({
    step: "do", stage: 1, prompt_id: "task.do", prompt_version: "1", tier: "top", effort: "medium", asked_model: "opus", bundle: "{}", state: "done",
    since: Date.now() - 1000, seen_at: Date.now(), max_attempts: 1, timeout_ms: 60_000,
  }).returning("id")))!.id);
  const agentRun = Number((await db.get(db.k.insertInto("agent_runs").values({
    step: "do", stage: 1, prompt_id: "task.do", prompt_version: "1", provider: "remote", model: "opus", state: "done", started_at: at, call_id: call,
  }).returning("id")))!.id);
  const start = { text: "failed: workspace exec could not start: error dialing backend", isError: true, infra: true, layer: "cluster", start: "exec" };
  await db.run(db.k.insertInto("workspace_calls").values(Array.from({ length: 3 }, () => ({
    workspace_id: wsId, run_id: agentRun, tool: "shell", args: "{}", state: "done", result: JSON.stringify(start), created_at: new Date().toISOString(),
  }))));
  const deps: SessionDeps = {
    turn: async () => ({ callId: String(call), report: { outcome: "failed", summary: "The workspace did not answer" }, cost: 0 }),
    workspace: {
      workspaceFor: async (_db, s, seed) => ({ id: String(wsId), repo: s.item.repo, head: seed.ref! }),
      placeInputs: async () => {},
      readChange: async () => null,
      releaseWorkspace: async () => {},
    },
    taskState: async () => "running",
    inputs: {
      item: async () => ({ title: "Bump craft-libs", body: "", comments: [] }), parts: async () => [], question: async () => null,
      prDiff: async () => ({ ok: true, text: "" }), ciLogs: async () => [], ownerStatements: async () => [], quiet: async () => false,
    },
  };
  const end = await runTask(db, task(40, { kind: "do", scope: "read-only", pushes: false, trigger: {} }), run(40, 40), kind("do"), deps);
  assert.ok(end.end === "infra" && end.layer === "workspace", JSON.stringify(end));
  assert.ok(end.end === "infra" && end.error.startsWith("the workspace stopped answering") && end.error.includes("dialing backend"), "the error names the workspace stopping");
  await t.close();
});

test("a task cancelled just before a turn queues its call gets no call: the queue refuses, the run notes none and the try stops", async () => {
  const t = await testDatabase();
  try {
    const db = await t.open({ app: true });
    await saveSettings(db, [{ key: "core_v2", value: "1" }], "test");
    await putRepos(db, { name: item.repo, owner: "storytold", visibility: "public" });
    const now = new Date().toISOString();
    await db.run(db.k.insertInto("items").values({ repo: item.repo, number: item.number, kind: "pr", state: "OPEN", title: "t", body: "b", author: "alice", created_at: now, updated_at: now }));
    const ws = Number((await db.get(db.k.insertInto("workspaces").values({ repo: item.repo, base_sha: HEAD1, env_id: "k", state: "ready", state_at: now, created_at: now, updated_at: now }).returning("id")))!.id);
    let review: Awaited<ReturnType<typeof insertTask>> | null = null;
    // The inputs are placed in the workspace, and the task is cancelled right after: the turn's queue is the next look at it.
    const workspace: WorkspaceDeps = {
      async workspaceFor(_d, s, seed) { return { id: String(ws), repo: s.item.repo, head: seed.ref ?? HEAD1 }; },
      async placeInputs() { await moveTask(db, review!.id, ["running"], { state: "cancelled", at: now }); },
      async readChange() { return null; }, async releaseWorkspace() {},
    };
    review = await insertTask(db, { item, kind: "review", scope: "full", pushes: false, instruction: null, trigger: {}, requestedBy: null, headAtStart: HEAD1 }, now);
    assert.ok(await moveTask(db, review.id, ["queued"], { state: "running", at: now }));
    const run = await insertRun(db, { taskId: review.id, try: 1, runner: { login: "op", helper: null }, callId: null, workspaceId: null, claimedAt: now });
    const kind: KindModule = { kind: "review", seed: () => ({ at: "head", ref: null }), prompt: () => "Review the change.", scopeSentence: () => null, end: () => { throw new Error("no report"); } };
    const inputs: SessionDeps["inputs"] = {
      item: async () => ({ title: "Change", body: "", comments: [] }), parts: async () => [], question: async () => null, standing: async () => null, repoDocs: async () => [],
      reference: async () => false, isPr: async () => false, ciLogs: async () => [], ownerStatements: async () => [], quiet: async () => false, consumers: async () => [],
    };
    await assert.rejects(runTask(db, { ...review, state: "running" }, run, kind, { ...sessionDeps, workspace, inputs }), TaskStoppedError);
    assert.equal((await db.all(db.k.selectFrom("remote_calls").select("id"))).length, 0, "the turn queued no call");
    assert.equal((await db.get(db.k.selectFrom("workspaces").select("remote_call_id").where("id", "=", ws)))!.remote_call_id, null, "the workspace is bound to no call");
    assert.equal((await db.get(db.k.selectFrom("task_runs").select("call_id").where("id", "=", run.id)))!.call_id, null, "the run notes no call");
  } finally {
    await t.close();
  }
});

test("a task cancelled between a pass turn's stop check and its queue gets its call withdrawn, and the try stops", async () => {
  const t = await testDatabase();
  try {
    const db = await t.open({ app: true });
    await saveSettings(db, [{ key: "core_v2", value: "1" }], "test");
    await putRepos(db, { name: item.repo, owner: "storytold", visibility: "public" });
    const now = new Date().toISOString();
    await db.run(db.k.insertInto("items").values({ repo: item.repo, number: item.number, kind: "pr", state: "OPEN", title: "t", body: "b", author: "alice", created_at: now, updated_at: now }));
    const ws = Number((await db.get(db.k.insertInto("workspaces").values({ repo: item.repo, base_sha: HEAD1, env_id: "k", state: "ready", state_at: now, created_at: now, updated_at: now }).returning("id")))!.id);
    const workspace: WorkspaceDeps = {
      async workspaceFor(_d, s, seed) { return { id: String(ws), repo: s.item.repo, head: seed.ref ?? HEAD1 }; },
      async placeInputs() {}, async readChange() { return null; }, async releaseWorkspace() {},
    };
    const review = await insertTask(db, { item, kind: "review", scope: "full", pushes: false, instruction: null, trigger: {}, requestedBy: null, headAtStart: HEAD1 }, now);
    assert.ok(await moveTask(db, review.id, ["queued"], { state: "running", at: now }));
    const run = await insertRun(db, { taskId: review.id, try: 1, runner: { login: "op", helper: null }, callId: null, workspaceId: null, claimedAt: now });
    // A pass turn queues its call without noting it on the run (its record keeps it): the turn checks the task after queueing.
    const kind: KindModule = {
      kind: "review", seed: () => ({ at: "head", ref: null }), prompt: () => "Review the change.", scopeSentence: () => null, end: () => { throw new Error("no report"); },
      passes: async (_db, c) => {
        await c.turn("Look at the change.", { promptId: "task.review.find", model: "opus", effort: "medium" }, null, { key: "pass 0" });
        throw new Error("the pass went on");
      },
    };
    const inputs: SessionDeps["inputs"] = {
      item: async () => ({ title: "Change", body: "", comments: [] }), parts: async () => [], question: async () => null, standing: async () => null, repoDocs: async () => [],
      reference: async () => false, isPr: async () => false, ciLogs: async () => [], ownerStatements: async () => [], quiet: async () => false, consumers: async () => [],
    };
    // The pass turn's stop check finds the task running, and the task is cancelled right after it.
    const taskState: SessionDeps["taskState"] = async () => {
      await moveTask(db, review.id, ["running"], { state: "cancelled", at: now });
      return "running";
    };
    await assert.rejects(runTask(db, { ...review, state: "running" }, run, kind, { ...sessionDeps, workspace, inputs, taskState }), TaskStoppedError);
    const calls = await db.all(db.k.selectFrom("remote_calls").select(["state", "error"]));
    assert.equal(calls.length, 1, "the pass queued its call");
    assert.equal(calls[0]!.state, "failed");
    assert.match(String(calls[0]!.error), /withdrawn: task \d+ is cancelled/);
  } finally {
    await t.close();
  }
});
