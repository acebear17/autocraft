// The harness merge kinds (design 3.3) on a real git clone: a clean update is pushed as a merge commit with no model call; a
// conflicting update fails its try, naming the files; a conflict task seeds the item session at the merge commit with markers,
// sends markers left behind back to the session, and pushes the resolved tree as the merge commit. Through the reducer, a
// failed update on a conflicting PR starts `conflict` and asks nothing; a question these kinds report must read as commands.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { EMPTY_TREE, exec, Git, type Exec, type ExecResult } from "../src/github/git.ts";
import { CloneIncompleteError } from "../src/build/clone-repair.ts";
import { gate, type GateDeps } from "../src/task/gate.ts";
import type { GateInput, SessionReport, Task, TaskRun } from "../src/task/contract.ts";
import type { SessionDeps, TurnRequest } from "../src/task/session.ts";
import type { Seed, WorkspaceDeps } from "../src/task/workspace.ts";
import { resolvedRef, runConflict } from "../src/task/kinds/conflict.ts";
import { runCiFix } from "../src/task/kinds/ci-fix.ts";
import type { TreeReader } from "../src/task/protected.ts";
import { cutDetail, defaultHeadOf, LINT_DETAIL_MAX, reportEnd, runUpdate, updateKind, type MergeSide, type MergeSource } from "../src/task/kinds/update.ts";
import { TAKEOVER_BEHIND_COMMITS } from "../src/task/takeover-text.ts";
import type { Facts, ItemKey } from "../src/item/contract.ts";
import { recheckItem, reduceItem, type ReduceDeps } from "../src/item/reduce.ts";
import { ownEdges, reviewFacts, unbuildableBase } from "../src/item/facts.ts";
import { loadItemRow, openQuestion, questionsOf } from "../src/data/item/index.ts";
import { endRun, endsWithoutProgress, insertRun, insertTask, loadRun, loadTask, moveTask, pinMergedDefault, tasksOf, triesAt, updateSession } from "../src/data/task/index.ts";
import { saveSettings } from "../src/data/control/settings.ts";
import { failQueuedTasks } from "../src/data/build/index.ts";
import { awaitBuildTask, GateCannot, gateTaskOnce, LINT_STEP, SourceRefusedError } from "../src/task/build-check.ts";
import { readLint } from "../src/task/lint/index.ts";
import { InfraError } from "../src/effects/infra.ts";
import { downloadAndExtract, SourceRefused, sourceFailure, TarError } from "../src/worker/tarball.ts";
import { taskStep } from "../src/runner/core-steps.ts";
import { JobScope } from "../src/runner/job-scope.ts";
import { ParkedError, parkJob, withParking } from "../src/runner/park.ts";
import { carFixesAt, loadLanding, resolutionAt } from "../src/data/landing/index.ts";
import { connectDb, type Db } from "./helpers/raw-db.ts";
import { putRepos } from "./helpers/repos.ts";
import { testDatabase } from "./test-db.ts";

const item = { repo: "demo", number: 7 };
const who = { name: "Test", email: "test@invalid" };

async function repo(root: string) {
  const git = new Git(exec, root, "demo");
  await git.init();
  const commit = async (files: Record<string, string>, parents: string[]): Promise<string> => {
    const tree = await git.withFiles(EMPTY_TREE, Object.entries(files).map(([path, content]) => ({ path, mode: "100644", content })), join(root, `index-${Math.random()}`));
    return await git.commitMerge(tree, parents, "c\n", who);
  };
  const base = await commit({ "a.txt": "one\ntwo\nthree\n", "b.txt": "x\n" }, []);
  const main = await commit({ "a.txt": "ONE\ntwo\nthree\n", "b.txt": "x\n" }, [base]);
  const clean = await commit({ "a.txt": "one\ntwo\nthree\n", "b.txt": "y\n" }, [base]);
  const conflicting = await commit({ "a.txt": "uno\ntwo\nthree\n", "b.txt": "y\n" }, [base]);
  const side = (head: string): MergeSide => ({ git, head, defaultBranch: "main", defaultHead: main });
  return { git, base, main, clean, conflicting, side };
}

const task = (kind: Task["kind"], head: string): Task => ({
  id: 1, item, kind, scope: null, pushes: true, instruction: null, trigger: {}, requestedBy: null, headAtStart: head,
  state: "running", outcome: null, result: null, pushedHead: null, tries: 0, infraFailures: 0, notBefore: null, sessionId: null,
  createdAt: "2026-01-01T00:00:00Z", endedAt: null,
});
const run: TaskRun = {
  id: 1, taskId: 1, try: 1, runner: { login: "maintainer", helper: null }, callId: null, workspaceId: null, claimedAt: "2026-01-01T00:00:00Z",
  endedAt: null, end: null, gate: [], turns: 0, cost: 0, transcript: null,
};

/** The rows the gate's lease reads: task 1 running at `head`, and an item a maintainer approved for merge at that head. */
async function leased(db: Db, kind: Task["kind"], head: string): Promise<void> {
  await db.prepare(`INSERT INTO item_state (repo, number, kind, state, goal, approved_by, approved_at, accepted_head, updated_at)
    VALUES ('demo', 7, 'pr', 'working', 'merge', 'maintainer', ?, ?, ?)`).run(run.claimedAt, head, run.claimedAt);
  await db.prepare("INSERT INTO tasks (id, repo, number, kind, pushes, state, head_at_start, created_at) VALUES (1, 'demo', 7, ?, 1, 'running', ?, ?)")
    .run(kind, head, run.claimedAt);
}

function gateSeams(checked: GateInput[], pushed: GateInput[], tree: TreeReader): GateDeps {
  return {
    tree: async () => tree,
    lint: async () => [],
    pushCheck: async (i) => { checked.push(i); return []; },
    push: async (i) => { pushed.push(i); return { ok: true, head: i.commit }; },
    licences: async () => new Map(),
    npmLicences: async () => new Map(),
  };
}

test("a finding that a car base cannot be built holds only at the head it was found at, and a gone end or a size refusal holds nothing", () => {
  const found = (id: number, head: string, carBase: NonNullable<Task["result"]>["carBase"]): Task =>
    ({ ...task("conflict", head), id, state: "done", outcome: "nothing-to-do", result: { summary: "base", carBase } });
  const base = "c".repeat(40);
  const bad = { base, why: "unbuildable" as const, detail: "symlink to an absolute path: /srv/app/node_modules" };
  const tasks = [found(1, "h1", bad)];
  assert.equal(unbuildableBase(tasks, [], base, "h1", "m1")?.taskId, 1);
  assert.equal(unbuildableBase(tasks, [], base, "h2", "m1"), null, "the head moved");
  assert.equal(unbuildableBase(tasks, [], "d".repeat(40), "h1", "m1"), null, "another base");
  assert.equal(unbuildableBase([found(2, "h1", { ...bad, why: "gone" })], [], base, "h1", "m1"), null, "a gone end is read again live");
  assert.equal(unbuildableBase([found(3, "h1", { ...bad, detail: "archive too large when unpacked" })], [], base, "h1", "m1"), null, "a size refusal clears with the limit");
  const sized = "the source of demo@cccccccc is more than 1.4 MiB, over the 1 MiB source size limit (setting source_max_mib:demo)";
  assert.equal(unbuildableBase([found(4, "h1", { ...bad, detail: sized })], [], base, "h1", "m1"), null, "a size refusal worded with its size and setting clears with the limit too");
  const asked = (head: string, defaultHead?: string) => ({
    id: 1, item, state: "withdrawn", askedAt: "2026-01-01T00:00:00Z", kind: "cannot", text: "", recommendation: [],
    cause: { kind: "cannot", head, rule: "base-unbuildable", base, ...(defaultHead ? { defaultHead } : {}) },
  }) as unknown as Parameters<typeof unbuildableBase>[1][number];
  assert.equal(unbuildableBase(tasks, [asked("h1", "m1")], base, "h1", "m1")?.asked, true);
  assert.equal(unbuildableBase(tasks, [asked("h0", "m1")], base, "h1", "m1")?.asked, false, "asked at another head");
  assert.equal(unbuildableBase(tasks, [asked("h1", "m0")], base, "h1", "m1")?.asked, false, "asked at another default head");
});

test("a cut lint detail never starts its kept end inside a surrogate pair", () => {
  const cut = cutDetail(`${"x".repeat(100)}${"😀".repeat(LINT_DETAIL_MAX)}`);
  assert.ok(cut.length <= LINT_DETAIL_MAX);
  assert.ok(cut.isWellFormed(), JSON.stringify(cut.slice(0, 20)));
});

test("a clean update needs no model and pushes a merge commit; a conflict or a lint refusal of the clean merge hands over to a conflict task; a refused push is no fault of AutoCraft's own", async () => {
  const root = mkdtempSync(join(tmpdir(), "merge-kinds-"));
  const t = await testDatabase();
  const db = await t.open({ app: true });
  try {
    const r = await repo(root);
    await putRepos(db, { name: "demo" });
    await db.prepare("INSERT INTO items (repo, number, kind, state, title, body, head_oid, head_repo) VALUES ('demo', 7, 'pr', 'OPEN', 't', 'b', ?, 'storytold/demo')").run(r.clean);
    await leased(db, "update", r.clean);
    const checked: GateInput[] = [], pushed: GateInput[] = [];
    const deps = { gate: gateSeams(checked, pushed, r.git), recordGate: async () => {}, identity: async () => who };

    const end = await runUpdate(db, task("update", r.clean), run, { ...deps, source: async () => r.side(r.clean) });
    assert.equal(end.end === "outcome" && end.outcome, "pushed");
    assert.equal(checked.length, 0, "a clean merge runs no push check");
    assert.equal(pushed.length, 1);
    const sha = end.end === "outcome" && end.outcome === "pushed" ? end.pushedHead! : "";
    assert.deepEqual((await r.git.must(["rev-list", "--parents", "-n1", sha])).trim().split(" ").slice(1), [r.clean, r.main], "the push is a merge of the head and the default branch");
    assert.equal(await r.git.must(["cat-file", "blob", `${sha}:a.txt`]), "ONE\ntwo\nthree\n");

    const conflict = await runUpdate(db, task("update", r.conflicting), run, { ...deps, source: async () => r.side(r.conflicting) });
    assert.ok(conflict.end === "outcome" && conflict.outcome === "nothing-to-do", "a conflict is no failed try of the update");
    assert.deepEqual(conflict.result?.unclean, { base: r.main, files: ["a.txt"] }, "it names the default branch head and the files for the conflict task");
    assert.equal(pushed.length, 1, "a conflicting update pushes nothing");

    // GitHub denies the push for good. On a branch in the repo itself (a missing permission of the app) a person is asked; a fork's
    // branch leaves the merge to a batch. A lint failure of the merged tree is a work failure.
    const deny = { ...deps, gate: { ...deps.gate, push: async () => ({ ok: false as const, detail: "no permission", denied: true as const }) }, source: async () => r.side(r.clean) };
    const own = await runUpdate(db, task("update", r.clean), run, deny);
    assert.ok(own.end === "outcome" && own.outcome === "failed" && own.cannot?.rule === "cannot-push", "a refusal in the repo itself asks a person");
    await putRepos(db, { name: "demo" });
    await db.prepare("UPDATE items SET head_repo = 'someone/demo', maintainer_can_modify = 1 WHERE number = 7").run();
    const denied = await runUpdate(db, task("update", r.clean), run, deny);
    assert.ok(denied.end === "outcome" && denied.outcome === "nothing-to-do" && denied.result.landing?.why === "push-denied", "a push a fork's branch refuses for good leaves the merge to a batch");
    // A clean merge the lint checks refuse is a conflict with the default branch git does not see: it names the default head and
    // the lint problems for the conflict task, and is no try without progress.
    const lint = await runUpdate(db, task("update", r.clean), run, { ...deps, gate: { ...deps.gate, lint: async () => [{ step: "lint", code: "lint-script", path: "b.txt", line: 1, detail: "TS2741: Property 'commandItems' is missing" }] }, source: async () => r.side(r.clean) });
    assert.ok(lint.end === "outcome" && lint.outcome === "nothing-to-do", JSON.stringify(lint));
    assert.equal(lint.result.unclean?.base, r.main);
    assert.deepEqual(lint.result.unclean?.files, []);
    assert.ok(lint.result.unclean?.problems?.some((p) => p.includes("b.txt") && p.includes("commandItems")), JSON.stringify(lint.result));
    assert.equal(endsWithoutProgress({ kind: "update", scope: null, pushes: true }, lint.outcome, lint.result), false);
    // A long log tail keeps what failed and its end, where the error is.
    const log = `pnpm run check failed on the changed tree (it passes on the base):\n${"ok line\n".repeat(LINT_DETAIL_MAX)}error TS2741 at the end`;
    const long = await runUpdate(db, task("update", r.clean), run, { ...deps, gate: { ...deps.gate, lint: async () => [{ step: "lint", code: "lint-script", detail: log }] }, source: async () => r.side(r.clean) });
    const kept = long.end === "outcome" ? long.result?.unclean?.problems?.[0] ?? "" : "";
    assert.ok(kept.length <= LINT_DETAIL_MAX && kept.length < log.length, `${kept.length}`);
    assert.ok(kept.startsWith("pnpm run check failed") && kept.endsWith("error TS2741 at the end"), kept.slice(0, 200));
    // A problem of the PR's own change, and what only a person can change, are no conflict with the default branch.
    const large = await runUpdate(db, task("update", r.clean), run, { ...deps, gate: { ...deps.gate, lint: async () => [{ step: "lint", code: "too-large", detail: "Make the change smaller" }] }, source: async () => r.side(r.clean) });
    assert.ok(large.end === "outcome" && large.outcome === "failed" && !large.result?.unclean, JSON.stringify(large));
    const sources = { rule: "package-sources" as const, detail: "the default branch already names package sources AutoCraft does not fetch with" };
    const cannot = await runUpdate(db, task("update", r.clean), run, { ...deps, gate: { ...deps.gate, lint: async () => { throw new GateCannot(sources); } }, source: async () => r.side(r.clean) });
    assert.ok(cannot.end === "outcome" && cannot.outcome === "failed" && cannot.cannot?.rule === "package-sources" && !cannot.result?.unclean, JSON.stringify(cannot));
    // A push that cannot read an object of AutoCraft's clone after its repair ends on the clone, keyed on the task's head: no failed try.
    const lacking = await runUpdate(db, task("update", r.clean), run, { ...deps, gate: { ...deps.gate, lint: async () => { throw new CloneIncompleteError("demo", r.clean, ["e".repeat(40)]); } }, source: async () => r.side(r.clean) });
    assert.ok(lacking.end === "clone-incomplete" && lacking.head === r.clean && lacking.on === "pr" && lacking.lacks === 1, JSON.stringify(lacking));
  } finally {
    await t.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("an update whose gate waits for a queued build task parks its job and does not end; woken by the task's end, the run goes on to its push", async () => {
  const root = mkdtempSync(join(tmpdir(), "merge-kinds-"));
  const t = await testDatabase();
  const db = await t.open({ app: true });
  try {
    const r = await repo(root);
    await putRepos(db, { name: "demo" });
    await saveSettings(db, [{ key: "core_v2", value: "1" }], "test");
    await db.prepare("INSERT INTO items (repo, number, kind, state, title, body, head_oid, head_repo) VALUES ('demo', 7, 'pr', 'OPEN', 't', 'b', ?, 'storytold/demo')").run(r.clean);
    await leased(db, "update", r.clean);
    const harnessRun = await insertRun(db, { taskId: 1, try: 1, runner: null, callId: null, workspaceId: null, claimedAt: run.claimedAt });
    const at = new Date().toISOString();
    const jobId = Number((await db.get(db.k.insertInto("jobs").values({ step: "task", params: JSON.stringify({ task: 1 }), requested_by: "core", requested_at: at, state: "running", started_at: at, pid: 4242 }).returning("id")))!.id);
    const checked: GateInput[] = [], pushed: GateInput[] = [];
    const seams = gateSeams(checked, pushed, r.git);
    // The gate's lint as the real one waits: a build task of the merged tree, read once it ended.
    const gd: GateDeps = {
      ...seams,
      async lint(input, d) {
        const id = await gateTaskOnce(d, {
          jobId, step: LINT_STEP, repo: "demo", number: 7, headSha: input.base, baseSha: r.main, requires: { os: "linux", toolchains: ["rust-stable"] },
          plan: [{ name: "clippy", cmd: ["true"], network: "none", timeoutSec: 60 }], patch: "diff --git a/a.txt b/a.txt\n",
        }, async () => false);
        await awaitBuildTask(d, id);
        return [];
      },
    };
    const update = { ...updateKind, run: (d: Db, tk: Task, rn: TaskRun) => runUpdate(d, tk, rn, { gate: gd, recordGate: async () => {}, identity: async () => who, source: async () => r.side(r.clean) }) };
    // One execution of the task job, as its host runs it: a fresh scope with its waits parkable.
    const execute = async (resumes: number) => await new JobScope(jobId, () => {}).run(() => withParking({ db, jobId, waits: resumes }, () =>
      taskStep(db, new Date().toISOString(), { kinds: { update } }, { taskId: 1, job: { id: jobId, resumes } })));

    const thrown = await execute(0).then(() => null, (e: unknown) => e);
    assert.ok(thrown instanceof ParkedError, "the wait for the queued build task parks the run instead of failing it");
    assert.equal((await loadRun(db, harnessRun.id))!.end, null, "the parked run has not ended");
    assert.equal((await loadTask(db, 1))!.state, "running");
    assert.equal(await parkJob(db, jobId, thrown.req), "waiting");
    assert.equal(pushed.length, 0);

    const [build] = await db.all(db.k.selectFrom("build_tasks").select("id"));
    await failQueuedTasks(db, [{ id: build!.id, summary: "no environment runs it" }], new Date().toISOString());
    const woken = (await db.get(db.k.selectFrom("jobs").select(["state", "resumes"]).where("id", "=", jobId)))!;
    assert.equal(woken.state, "queued", "the build task's end woke the job");
    await db.run(db.k.updateTable("jobs").set({ state: "running", started_at: new Date().toISOString() }).where("id", "=", jobId));

    await execute(Number(woken.resumes));
    const ended = (await loadRun(db, harnessRun.id))!.end;
    assert.equal(ended?.end === "outcome" && ended.outcome, "pushed", "the woken job runs the run on to its push");
    assert.equal(pushed.length, 1, "the merge was pushed once");
    assert.equal((await db.all(db.k.selectFrom("build_tasks").select("id"))).length, 1, "the resumed run read the build task it waited for and queued none");
  } finally {
    await t.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("an update run merges the default head of its first execution again when it runs again; a pinned head the branch no longer holds falls back to the tip", async () => {
  const root = mkdtempSync(join(tmpdir(), "merge-kinds-"));
  const t = await testDatabase();
  const db = await t.open({ app: true });
  try {
    const r = await repo(root);
    await putRepos(db, { name: "demo" });
    await db.prepare("INSERT INTO items (repo, number, kind, state, title, body, head_oid, head_repo) VALUES ('demo', 7, 'pr', 'OPEN', 't', 'b', ?, 'storytold/demo')").run(r.clean);
    await leased(db, "update", r.clean);
    const open = await insertRun(db, { taskId: 1, try: 1, runner: null, callId: null, workspaceId: null, claimedAt: run.claimedAt });
    const checked: GateInput[] = [], pushed: GateInput[] = [];
    const seams = gateSeams(checked, pushed, r.git);
    const deps = { recordGate: async () => {}, identity: async () => who };
    const pins: (string | undefined)[] = [];
    let tip = r.main;
    const source: MergeSource = async (_db, _task, pin) => { pins.push(pin); return { ...r.side(r.clean), defaultHead: pin ?? tip }; };
    await saveSettings(db, [{ key: "core_v2", value: "1" }], "test");
    const kinds = (g: GateDeps) => ({ update: { ...updateKind, run: (d: Db, tk: Task, rn: TaskRun) => runUpdate(d, tk, rn, { ...deps, source, gate: g }) } });
    const openRun = async () => (await loadRun(db, open.id))!;

    // The first execution parks at the gate (its build task still runs): the run stays open with the head it merged recorded.
    const parkedAt = new ParkedError({ on: ["build:1"], until: Date.now() + 60_000 });
    await assert.rejects(taskStep(db, new Date().toISOString(), { kinds: kinds({ ...seams, lint: async () => { throw parkedAt; } }) }, { taskId: 1, job: { id: 1, resumes: 0 } }), (e) => e === parkedAt);
    assert.equal(pins[0], undefined, "the first execution has no pinned head");
    assert.equal((await openRun()).endedAt, null, "a parked update run is not ended");
    assert.equal((await openRun()).mergedDefault, r.main, "the first execution records the head it merged");

    // The default branch moves on; the job, woken, goes on with the open run and merges the head it merged before.
    const tree = await r.git.withFiles(EMPTY_TREE, [{ path: "a.txt", mode: "100644", content: "ONE\ntwo\nthree\n" }, { path: "b.txt", mode: "100644", content: "x\n" }, { path: "c.txt", mode: "100644", content: "new\n" }], join(root, "index-moved"));
    tip = await r.git.commitMerge(tree, [r.main], "moved\n", who);
    await taskStep(db, new Date().toISOString(), { kinds: kinds(seams) }, { taskId: 1, job: { id: 1, resumes: 1 } });
    assert.equal(pins[1], r.main, "a later execution of the open run gets the recorded head");
    const end = (await openRun()).end;
    assert.equal(end?.end === "outcome" && end.outcome, "pushed", "a woken job runs the open update run again instead of losing it");
    const sha = end?.end === "outcome" && end.outcome === "pushed" ? end.pushedHead! : "";
    assert.deepEqual((await r.git.must(["rev-list", "--parents", "-n1", sha])).trim().split(" ").slice(1), [r.clean, r.main], "the merge is of the recorded head, not the moved tip");

    // A recorded head the branch no longer holds (a force-push took it off) gives way to the tip; a failed fetch of the branch is no such sign.
    const moved = await r.git.commitMerge(tree, [r.base], "rewritten\n", who);
    const branch = (at: string) => ({ fetchBase: async () => at, git: (args: string[]) => r.git.git(args) });
    assert.equal(await defaultHeadOf(branch(tip), "storytold", "demo", "main", r.main), r.main, "a pin the branch holds is kept");
    assert.equal(await defaultHeadOf(branch(moved), "storytold", "demo", "main", r.main), moved, "a pin the branch no longer holds gives way to the tip");
    assert.equal(await defaultHeadOf(branch(tip), "storytold", "demo", "main"), tip, "with no pin the tip is merged");
    await assert.rejects(defaultHeadOf({ ...branch(tip), fetchBase: async () => { throw new Error("network down"); } }, "storytold", "demo", "main", r.main), /network down/);
    const again = await insertRun(db, { taskId: 1, try: 2, runner: null, callId: null, workspaceId: null, claimedAt: run.claimedAt });
    await pinMergedDefault(db, again.id, r.main);
    await runUpdate(db, task("update", r.clean), (await loadRun(db, again.id))!, { ...deps, source: async (_d, _t, pin) => ({ ...r.side(r.clean), defaultHead: await defaultHeadOf(branch(moved), "storytold", "demo", "main", pin) }), gate: seams });
    assert.equal((await loadRun(db, again.id))?.mergedDefault, moved, "after a fallback the run records the tip");
  } finally {
    await t.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("a review takeover's update merges only a branch far behind the default branch, and a conflict leaves the branch as it is", async () => {
  const root = mkdtempSync(join(tmpdir(), "merge-kinds-"));
  const t = await testDatabase();
  const db = await t.open({ app: true });
  try {
    const r = await repo(root);
    await putRepos(db, { name: "demo" });
    await db.prepare("INSERT INTO items (repo, number, kind, state, title, body, head_oid, head_repo) VALUES ('demo', 7, 'pr', 'OPEN', 't', 'b', ?, 'storytold/demo')").run(r.clean);
    await leased(db, "update", r.clean);
    const checked: GateInput[] = [], pushed: GateInput[] = [];
    const deps = { gate: gateSeams(checked, pushed, r.git), recordGate: async () => {}, identity: async () => who };
    const takeover = (head: string): Task => ({ ...task("update", head), trigger: { takeover: { reviews: [{ id: "PRR_1", login: "dana", at: "2026-01-01T00:00:00Z" }], clock: "2026-01-01T00:00:00Z" } } });

    // A branch one commit behind is left as it is: the takeover works on it.
    const near = await runUpdate(db, takeover(r.clean), run, { ...deps, source: async () => r.side(r.clean) });
    assert.equal(near.end === "outcome" && near.outcome, "nothing-to-do");
    const conflict = await runUpdate(db, takeover(r.conflicting), run, { ...deps, source: async () => r.side(r.conflicting) });
    assert.equal(conflict.end === "outcome" && conflict.outcome, "nothing-to-do", "a conflict is no failed try of the takeover's update");
    assert.equal(pushed.length, 0);

    // The default branch far ahead (main is one commit past the base already): the takeover's update merges it like any update.
    let tip = r.main;
    for (let i = 1; i < TAKEOVER_BEHIND_COMMITS; i++) {
      const tree = await r.git.withFiles(EMPTY_TREE, [{ path: "a.txt", mode: "100644", content: "ONE\ntwo\nthree\n" }, { path: "b.txt", mode: "100644", content: "x\n" }, { path: "c.txt", mode: "100644", content: `${i}\n` }], join(root, `index-${i}`));
      tip = await r.git.commitMerge(tree, [tip], `c${i}\n`, who);
    }
    const far = await runUpdate(db, takeover(r.clean), run, { ...deps, source: async () => ({ ...r.side(r.clean), defaultHead: tip }) });
    assert.equal(far.end === "outcome" && far.outcome, "pushed");
    assert.equal(pushed.length, 1);
  } finally {
    await t.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("on a fork's branch, an update or conflict whose merge brings in workflow changes pushes nothing and runs no model", async () => {
  const root = mkdtempSync(join(tmpdir(), "merge-kinds-"));
  const t = await testDatabase();
  const db = await t.open({ app: true });
  try {
    const git = new Git(exec, root, "demo");
    await git.init();
    const commit = async (files: Record<string, string>, parents: string[]): Promise<string> => {
      const tree = await git.withFiles(EMPTY_TREE, Object.entries(files).map(([path, content]) => ({ path, mode: "100644", content })), join(root, `index-${Math.random()}`));
      return await git.commitMerge(tree, parents, "c\n", who);
    };
    const ci = ".github/workflows/ci.yml";
    const base = await commit({ "a.txt": "one\n", "b.txt": "x\n", [ci]: "v1\n" }, []);
    const main = await commit({ "a.txt": "ONE\n", "b.txt": "x\n", [ci]: "v2\n" }, [base]);
    const clean = await commit({ "a.txt": "one\n", "b.txt": "y\n", [ci]: "v1\n" }, [base]);
    const conflicting = await commit({ "a.txt": "uno\n", "b.txt": "y\n", [ci]: "v1\n" }, [base]);
    const side = (head: string): MergeSide => ({ git, head, defaultBranch: "main", defaultHead: main });
    await putRepos(db, { name: "demo" });
    await db.prepare("INSERT INTO items (repo, number, kind, state, title, body, head_oid, head_repo) VALUES ('demo', 7, 'pr', 'OPEN', 't', 'b', ?, 'storytold/demo')").run(clean);
    await leased(db, "update", clean);
    const checked: GateInput[] = [], pushed: GateInput[] = [];
    const deps = { gate: gateSeams(checked, pushed, git), recordGate: async () => {}, identity: async () => who };

    const onFork = async () => ({ fork: true, editsOff: false, app: true });
    const end = await runUpdate(db, task("update", clean), run, { ...deps, source: async () => side(clean), branch: onFork });
    assert.ok(end.end === "outcome" && end.outcome === "nothing-to-do");
    assert.equal(end.result.landing?.why, "fork-workflows");
    assert.match(end.result.landing?.detail ?? "", /ci\.yml/);
    assert.equal(pushed.length, 0);
    const same = await runUpdate(db, task("update", clean), run, { ...deps, source: async () => side(clean), branch: async () => ({ fork: false, editsOff: false, app: true }) });
    assert.equal(same.end === "outcome" && same.outcome, "pushed", "a branch in the repo itself takes the merge");

    const session = { turn: async () => { throw new Error("no model runs"); } } as unknown as SessionDeps;
    const conflict = await runConflict(db, task("conflict", conflicting), run, { ...deps, session, source: async () => side(conflicting), branch: onFork });
    assert.ok(conflict.end === "outcome" && conflict.outcome === "nothing-to-do" && conflict.result.landing?.why === "fork-workflows");
    assert.equal(pushed.length, 1);
  } finally {
    await t.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("a ci-fix on a fork's branch, seeded at a merge that brings in workflow changes, pushes its change on the head alone", async () => {
  const root = mkdtempSync(join(tmpdir(), "merge-kinds-"));
  const t = await testDatabase();
  const db = await t.open({ app: true });
  try {
    const git = new Git(exec, root, "demo");
    await git.init();
    const commit = async (files: Record<string, string>, parents: string[]): Promise<string> => {
      const tree = await git.withFiles(EMPTY_TREE, Object.entries(files).map(([path, content]) => ({ path, mode: "100644", content })), join(root, `index-${Math.random()}`));
      return await git.commitMerge(tree, parents, "c\n", who);
    };
    const ci = ".github/workflows/ci.yml";
    const base = await commit({ "a.txt": "one\n", "b.txt": "x\n", [ci]: "v1\n" }, []);
    const main = await commit({ "a.txt": "ONE\n", "b.txt": "x\n", [ci]: "v2\n" }, [base]);
    const head = await commit({ "a.txt": "one\n", "b.txt": "y\n", [ci]: "v1\n" }, [base]);
    await putRepos(db, { name: "demo" });
    await db.prepare("INSERT INTO items (repo, number, kind, state, title, body, head_oid, head_repo) VALUES ('demo', 7, 'pr', 'OPEN', 't', 'b', ?, 'storytold/demo')").run(head);
    // The session's edit of the merged tree: first b.txt, which the head has as the merge does; then a.txt, which the merge changed.
    const edits: Record<string, string>[] = [{ "b.txt": "z\n" }, { "a.txt": "ONE!\n" }];
    const seeds: Seed[] = [], gated: GateInput[] = [], prompts: string[] = [];
    const workspace: WorkspaceDeps = {
      async workspaceFor(_db, s, seed) { seeds.push(seed); return { id: "1", repo: s.item.repo, head: seed.ref! }; },
      async placeInputs() {},
      async readChange(_db, _ws, seedRef) {
        const files = Object.entries(edits.shift()!).map(([path, content]) => ({ path, mode: "100644", content }));
        const tree = await git.withFiles(`${seedRef}^{tree}`, files, join(root, `index-${Math.random()}`));
        return { commit: await git.commit(tree, seedRef, "fix\n", who), diff: [] };
      },
      async releaseWorkspace() {},
    };
    const session: SessionDeps = {
      async turn(o: TurnRequest) { prompts.push(o.prompt); return { callId: "1", report: { outcome: "pushed", summary: "Fix the test" } satisfies SessionReport, cost: 0 }; },
      taskState: async () => "running",
      workspace,
      recordGate: async () => {},
      gate: async (_d, input) => { gated.push(input); return { pass: true, head: input.commit, steps: [] }; },
      inputs: {
        item: async () => ({ title: "t", body: "", comments: [] }), parts: async () => [], question: async () => null,
        prDiff: async () => ({ ok: true, text: "" }), ciLogs: async () => [], ownerStatements: async () => [],
      },
    };
    const fixTask: Task = { ...task("ci-fix", head), trigger: { failingChecks: ["test"], failingTests: ["t1"] } };
    const deps = {
      session, identity: async () => who, branch: async () => ({ fork: true, editsOff: false, app: true }),
      tested: async () => ({ merge: true, base: null }), source: async () => ({ git, head, defaultBranch: "main", defaultHead: main }),
    };

    // A PR ejected from a merge car whose CI fix runs on the moved default branch (`onMain`): the merge with it brings in workflow
    // changes, which GitHub refuses to take from the app on a fork, so only the session's change goes onto the PR's head, and the
    // head records no landing refusal (the train merges the default branch in its car).
    edits.unshift({ "b.txt": "w\n" });
    const ejectedTask: Task = { ...task("ci-fix", head), id: 99, trigger: { failingChecks: ["test"], failingTests: ["t1"], failedBatch: { id: 8, summary: null }, ciAt: main, onMain: main } };
    const ejectedEnd = await runCiFix(db, ejectedTask, run, deps);
    assert.ok(ejectedEnd.end === "outcome" && ejectedEnd.outcome === "pushed", JSON.stringify(ejectedEnd));
    assert.equal(seeds[0]!.at, "merge-commit", "the session works on the head merged with the moved default branch");
    const pushed = gated[0]!.commit;
    assert.deepEqual((await git.must(["rev-list", "--parents", "-n1", pushed])).trim().split(" ").slice(1), [head], "one commit on the PR's own head");
    assert.equal(await git.must(["cat-file", "blob", `${pushed}:b.txt`]), "w\n");
    assert.equal(await git.must(["cat-file", "blob", `${pushed}:${ci}`]), "v1\n", "none of the default branch's workflow changes is pushed");
    assert.equal(await git.must(["cat-file", "blob", `${pushed}:a.txt`]), "one\n", "nor any other change of the default branch");
    assert.equal(ejectedEnd.result?.landing, undefined);
    assert.equal((await loadLanding(db, [{ repo: "demo", number: 7, head }])).get("demo#7")?.refusal ?? null, null);
    seeds.length = 0;
    gated.length = 0;

    const end = await runCiFix(db, fixTask, run, deps);
    assert.equal(seeds[0]!.at, "merge-commit", "the session works on the tree CI tested");
    assert.ok(end.end === "outcome" && end.outcome === "pushed");
    const sha = gated[0]!.commit;
    assert.equal(gated[0]!.base, head);
    assert.equal(gated[0]!.parents, undefined, "the gate judges the commit against the head alone");
    assert.deepEqual((await git.must(["rev-list", "--parents", "-n1", sha])).trim().split(" ").slice(1), [head]);
    assert.equal(await git.must(["cat-file", "blob", `${sha}:b.txt`]), "z\n");
    assert.equal(await git.must(["cat-file", "blob", `${sha}:${ci}`]), "v1\n", "none of the default branch's workflow changes is pushed");
    // The session is told that only its change goes onto the head, not the merge it works on.
    assert.ok(prompts.length > 0);
    for (const p of prompts) {
      assert.doesNotMatch(p, /pushes that merge/, "the prompt does not say the merged tree is pushed");
      assert.match(p, /applies only your change to the pull request's head/);
    }

    // A change to lines the default branch brought in cannot apply on the head: a second try from the same seed meets the same
    // head, so the try ends with a cannot the reducer carries or asks about at once.
    const failed = await runCiFix(db, fixTask, run, deps);
    assert.ok(failed.end === "outcome" && failed.outcome === "failed");
    assert.match(failed.why, /does not apply cleanly.*a\.txt/);
    assert.equal(failed.cannot?.rule, "fork-workflows");
    assert.match(failed.cannot?.detail ?? "", /a\.txt/);
    assert.equal(failed.cannot?.onHead, true, "the cannot says no change of AutoCraft's waits to be pushed");
    assert.equal(gated.length, 1);

    // A change to lines the merge brought in that the head already holds makes no difference there: the same cannot.
    edits.push({ "a.txt": "one\n" });
    const same = await runCiFix(db, fixTask, run, deps);
    assert.ok(same.end === "outcome" && same.outcome === "failed");
    assert.match(same.why, /makes no difference/);
    assert.equal(same.cannot?.rule, "fork-workflows");
    assert.match(same.cannot?.detail ?? "", /makes no difference/);
    assert.equal(same.cannot?.onHead, true);
    assert.equal(gated.length, 1);

    // A failed end that has nothing to do with the head stays a plain failed end, which a retry follows. The first turn is cut and
    // its note reads a change that conflicts on the head; the session reverts it, and the gate then refuses the clean change.
    edits.push({ "a.txt": "ONE!\n" }, { "b.txt": "v\n" }, { "b.txt": "v\n" }, { "b.txt": "v\n" });
    let turns = 0;
    const refused: GateInput[] = [];
    const refusing: SessionDeps = {
      ...session,
      async turn(o: TurnRequest) {
        prompts.push(o.prompt);
        if (turns++ === 0) return { callId: "1", report: null, cost: 0, stopped: { limit: "turns", error: "cut", lastText: null } };
        return { callId: "1", report: { outcome: "pushed", summary: "Fix the test" } satisfies SessionReport, cost: 0 };
      },
      gate: async (_d, input) => {
        refused.push(input);
        return { pass: false, step: "lint", problems: [{ step: "lint", code: "lint-script", detail: "lint failed" }] };
      },
    };
    const refusedEnd = await runCiFix(db, fixTask, run, { ...deps, session: refusing });
    assert.ok(refusedEnd.end === "outcome" && refusedEnd.outcome === "failed", JSON.stringify(refusedEnd));
    assert.match(refusedEnd.why, /the gate refused the change/);
    assert.equal(refusedEnd.cannot, undefined, "a failure that is not the change's on the head is no fork-workflows cannot");
    assert.equal(refused.length, 3);
    assert.equal(edits.length, 0);

    // The cut turn's note reads a change that conflicts on the head, and the next turn reports failed without a read: the end is
    // the session's own failure, not the head's.
    edits.push({ "a.txt": "ONE!\n" });
    turns = 0;
    gated.length = 0;
    const giving: SessionDeps = {
      ...session,
      async turn(o: TurnRequest) {
        prompts.push(o.prompt);
        if (turns++ === 0) return { callId: "1", report: null, cost: 0, stopped: { limit: "turns", error: "cut", lastText: null } };
        return { callId: "1", report: { outcome: "failed", summary: "Cannot fix the test" } satisfies SessionReport, cost: 0 };
      },
    };
    const gaveUp = await runCiFix(db, fixTask, run, { ...deps, session: giving });
    assert.ok(gaveUp.end === "outcome" && gaveUp.outcome === "failed", JSON.stringify(gaveUp));
    assert.doesNotMatch(gaveUp.why, /does not apply cleanly/);
    assert.equal(gaveUp.cannot, undefined, "a note's conflict does not make a later failed end a fork-workflows cannot");
    assert.equal(edits.length, 0, "the note read the conflicting change");
    assert.equal(gated.length, 0);
  } finally {
    await t.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("a conflict starts a session at the merge commit and pushes the resolved merge", async () => {
  const root = mkdtempSync(join(tmpdir(), "merge-kinds-"));
  const t = await testDatabase();
  const db = await t.open({ app: true });
  try {
    const r = await repo(root);
    await putRepos(db, { name: "demo" });
    await db.prepare("INSERT INTO items (repo, number, kind, state, title, body, head_oid, head_repo) VALUES ('demo', 7, 'pr', 'OPEN', 't', 'b', ?, 'storytold/demo')").run(r.conflicting);
    await leased(db, "conflict", r.conflicting);
    const seeds: Seed[] = [];
    const resolutions = ["<<<<<<< ours\nuno\n=======\nONE\n>>>>>>> theirs\ntwo\nthree\n", "uno\ntwo\nthree\n"];
    const workspace: WorkspaceDeps = {
      async workspaceFor(_db, s, seed) { seeds.push(seed); return { id: "1", repo: s.item.repo, head: seed.ref! }; },
      async placeInputs() {},
      async readChange(_db, _ws, base) {
        // The pod's tree after the session's edit, committed on the seed as the real reader does.
        const tree = await r.git.withFiles(`${base}^{tree}`, [{ path: "a.txt", mode: "100644", content: resolutions.shift()! }], join(root, `index-${Math.random()}`));
        return { commit: await r.git.commit(tree, base, "resolved\n", who), diff: [{ path: "a.txt", status: "modified", patch: "diff --git a/a.txt b/a.txt\n" }] };
      },
      async releaseWorkspace() {},
    };
    const turns: TurnRequest[] = [];
    const session: SessionDeps = {
      async turn(o) { turns.push(o); return { callId: String(turns.length), report: { outcome: "pushed", summary: "Resolve a.txt" } satisfies SessionReport, cost: 0 }; },
      taskState: async () => "running",
      workspace,
      recordGate: async () => {},
      inputs: {
        item: async () => ({ title: "Spanish numbers", body: "", comments: [] }), parts: async () => [], question: async () => null,
        prDiff: async () => ({ ok: true, text: "diff --git a/a.txt b/a.txt\n" }), ciLogs: async () => [], ownerStatements: async () => [],
      },
    };
    const checked: GateInput[] = [], pushed: GateInput[] = [];
    const end = await runConflict(db, task("conflict", r.conflicting), run, {
      session, gate: gateSeams(checked, pushed, r.git), identity: async () => who, source: async () => r.side(r.conflicting),
    });

    assert.equal(seeds[0]!.at, "merge-commit");
    const seed = seeds[0]!.ref!;
    assert.deepEqual((await r.git.must(["rev-list", "--parents", "-n1", seed])).trim().split(" ").slice(1), [r.conflicting, r.main]);
    assert.match(await r.git.must(["cat-file", "blob", `${seed}:a.txt`]), /^<{7} /m, "the session is seeded with the conflict markers");
    assert.match(turns[0]!.prompt, /- a\.txt/, "the prompt names the conflicted file");
    assert.equal(turns.length, 2, "markers left behind go back to the session");
    assert.match(turns[1]!.prompt, /conflict marker/);
    assert.equal(checked.length, 1, "the push check runs only on a resolution without markers");
    assert.match(checked[0]!.scopeSentence, /own change is the same/);
    assert.match(checked[0]!.scopeSentence, /\+uno/, "the push check sees how the PR's own change differs");

    assert.equal(end.end === "outcome" && end.outcome, "pushed");
    const sha = end.end === "outcome" && end.outcome === "pushed" ? end.pushedHead! : "";
    assert.equal(sha, pushed[0]!.commit);
    assert.deepEqual((await r.git.must(["rev-list", "--parents", "-n1", sha])).trim().split(" ").slice(1), [r.conflicting, r.main], "the markers never reach the branch");
    assert.equal(await r.git.must(["cat-file", "blob", `${sha}:a.txt`]), "uno\ntwo\nthree\n");
  } finally {
    await t.close();
    rmSync(root, { recursive: true, force: true });
  }
});

/**
 * The session seams of a run a restart cuts off, as task-resume.test.ts has them: the workspace notes its head on the session,
 * the first turn queues call 11 and then never settles (the job's process stopped), and a resumed turn takes the open call.
 * `cut()` arms the restart for the next turn; `readChange` commits `edit` on the base it is given, as the real reader does.
 */
function restartSeams(git: Git, root: string, edit: Record<string, string>) {
  const seeds: Seed[] = [], bases: string[] = [], turns: TurnRequest[] = [], gated: GateInput[] = [];
  let crash: (() => void) | null = null, call = 10;
  const workspace: WorkspaceDeps = {
    async workspaceFor(d, s, seed) {
      seeds.push(seed);
      await updateSession(d, s.id, { workspaceId: "5", head: seed.ref });
      s.workspaceId = "5";
      s.head = seed.ref;
      return { id: "5", repo: s.item.repo, head: seed.ref! };
    },
    async workspaceAsIs(_d, s, id) { return s.workspaceId === id && s.head ? { id, repo: s.item.repo, head: s.head } : null; },
    async placeInputs() {},
    async readChange(_d, _ws, base) {
      bases.push(base);
      const tree = await git.withFiles(`${base}^{tree}`, Object.entries(edit).map(([path, content]) => ({ path, mode: "100644", content })), join(root, `index-${Math.random()}`));
      return { commit: await git.commit(tree, base, "fix\n", who), diff: [{ path: Object.keys(edit)[0]!, status: "modified", patch: "diff --git a/x b/x\n" }] };
    },
    async releaseWorkspace() {},
  };
  const report: SessionReport = { outcome: "pushed", summary: "Fix it" };
  const session: SessionDeps = {
    async turn(o) {
      turns.push(o);
      if (o.adopt !== undefined) return { callId: o.adopt, report, cost: 0 };
      const id = String(++call);
      await o.queued?.(id);
      if (crash) { crash(); crash = null; return await new Promise<never>(() => {}); }
      return { callId: id, report, cost: 0 };
    },
    earlierCall: async () => "open",
    workspace,
    gate: async (_d, input) => { gated.push(input); return { pass: true, head: input.commit, steps: [] }; },
    recordGate: async () => {},
    taskState: async () => "running",
    inputs: {
      item: async () => ({ title: "t", body: "", comments: [] }), parts: async () => [], question: async () => null, isPr: async () => true,
      prDiff: async () => ({ ok: true, text: "diff --git a/a.txt b/a.txt\n" }), ciLogs: async () => [], ownerStatements: async () => [], quiet: async () => false,
    },
  };
  const cut = (): Promise<void> => new Promise((r) => { crash = r; });
  return { seeds, bases, turns, gated, session, cut };
}

test("a conflict run a restart cut off after the default branch moved goes on in its workspace with the merge it first made; another PR head starts the try again", async () => {
  const root = mkdtempSync(join(tmpdir(), "merge-kinds-"));
  const t = await testDatabase();
  const db = await t.open({ app: true });
  try {
    const r = await repo(root);
    await putRepos(db, { name: "demo" });
    await db.prepare("INSERT INTO items (repo, number, kind, state, title, body, head_oid, head_repo) VALUES ('demo', 7, 'pr', 'OPEN', 't', 'b', ?, 'storytold/demo')").run(r.conflicting);
    const s = restartSeams(r.git, root, { "a.txt": "uno\ntwo\nthree\n" });
    const spec = { item, kind: "conflict" as const, scope: null, pushes: true, instruction: null, trigger: {}, requestedBy: null, headAtStart: r.conflicting };
    const created = await insertTask(db, spec, run.claimedAt);
    const running = async (): Promise<Task> => ({ ...(await loadTask(db, created.id))!, state: "running" });
    const open = await insertRun(db, { taskId: created.id, try: 1, runner: { login: "maintainer", helper: null }, callId: null, workspaceId: null, claimedAt: run.claimedAt });
    let tip = r.main, prHead = r.conflicting;
    const source: MergeSource = async (_d, _t, pin) => ({ ...r.side(prHead), defaultHead: pin ?? tip });
    const deps = { session: s.session, identity: async () => who, source, branch: async () => ({ fork: false, editsOff: false, app: true }) };

    // The first execution is cut off while its call is open; the run records the default head it merged.
    const stopped = s.cut();
    void runConflict(db, await running(), open, deps);
    await stopped;
    const cut = (await loadRun(db, open.id))!;
    assert.equal(cut.callId, "11");
    assert.equal(cut.mergedDefault, r.main, "the first execution records the default head it merged");

    // The default branch moves on before the job runs again; the PR head stays the same.
    const tree = await r.git.withFiles(`${r.main}^{tree}`, [{ path: "c.txt", mode: "100644", content: "new\n" }], join(root, "index-moved"));
    tip = await r.git.commitMerge(tree, [r.main], "moved\n", who);
    const resumed = await runConflict(db, await running(), cut, deps);
    assert.equal(resumed.end === "outcome" && resumed.outcome, "pushed", JSON.stringify(resumed));
    assert.equal(s.turns[1]!.adopt, "11", "the resumed run takes its open call");
    assert.equal(s.seeds.length, 1, "the workspace is not reseeded");
    assert.equal(s.bases[0], s.seeds[0]!.ref, "the change is read against the seed the workspace holds");
    assert.deepEqual((await r.git.must(["rev-list", "--parents", "-n1", s.gated[0]!.commit])).trim().split(" ").slice(1), [r.conflicting, r.main], "the pushed merge is of the pinned default head, not the moved tip");
    assert.equal((await loadRun(db, open.id))!.mergedDefault, r.main);

    // The PR head in the merge moved: the seed cannot be made again, so the try starts again at the new one.
    prHead = await r.git.commitMerge(await r.git.withFiles(`${r.conflicting}^{tree}`, [{ path: "d.txt", mode: "100644", content: "d\n" }], join(root, "index-head")), [r.base], "head\n", who);
    const again = await runConflict(db, await running(), (await loadRun(db, open.id))!, deps);
    assert.equal(again.end === "outcome" && again.outcome, "pushed", JSON.stringify(again));
    assert.equal(s.turns[2]!.adopt, undefined, "the open call is not taken in a tree whose seed cannot be made again");
    assert.equal(s.seeds.length, 2, "the workspace is seeded at the new merge");
    assert.notEqual(s.seeds[1]!.ref, s.seeds[0]!.ref);
    assert.deepEqual((await r.git.must(["rev-list", "--parents", "-n1", s.seeds[1]!.ref!])).trim().split(" ").slice(1), [prHead, r.main]);
  } finally {
    await t.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("a ci-fix run a restart cut off after the default branch moved goes on in its workspace with the merge it first made; another PR head starts the try again", async () => {
  const root = mkdtempSync(join(tmpdir(), "merge-kinds-"));
  const t = await testDatabase();
  const db = await t.open({ app: true });
  try {
    const r = await repo(root);
    await putRepos(db, { name: "demo" });
    await db.prepare("INSERT INTO items (repo, number, kind, state, title, body, head_oid, head_repo) VALUES ('demo', 7, 'pr', 'OPEN', 't', 'b', ?, 'storytold/demo')").run(r.clean);
    const s = restartSeams(r.git, root, { "b.txt": "z\n" });
    const spec = { item, kind: "ci-fix" as const, scope: null, pushes: true, instruction: null, trigger: { failingChecks: ["test"] }, requestedBy: null, headAtStart: r.clean };
    const created = await insertTask(db, spec, run.claimedAt);
    const running = async (): Promise<Task> => ({ ...(await loadTask(db, created.id))!, state: "running" });
    const open = await insertRun(db, { taskId: created.id, try: 1, runner: { login: "maintainer", helper: null }, callId: null, workspaceId: null, claimedAt: run.claimedAt });
    let tip = r.main, prHead = r.clean;
    const source: MergeSource = async (_d, _t, pin) => ({ ...r.side(prHead), defaultHead: pin ?? tip });
    const deps = { session: s.session, identity: async () => who, source, tested: async () => ({ merge: true, base: null }), branch: async () => ({ fork: false, editsOff: false, app: true }) };

    const stopped = s.cut();
    void runCiFix(db, await running(), open, deps);
    await stopped;
    const cut = (await loadRun(db, open.id))!;
    assert.equal(cut.callId, "11");
    assert.equal(cut.mergedDefault, r.main, "the first execution records the default head it merged");
    assert.equal(s.seeds[0]!.at, "merge-commit");

    const tree = await r.git.withFiles(`${r.main}^{tree}`, [{ path: "c.txt", mode: "100644", content: "new\n" }], join(root, "index-moved"));
    tip = await r.git.commitMerge(tree, [r.main], "moved\n", who);
    const resumed = await runCiFix(db, await running(), cut, deps);
    assert.equal(resumed.end === "outcome" && resumed.outcome, "pushed", JSON.stringify(resumed));
    assert.equal(s.turns[1]!.adopt, "11", "the resumed run takes its open call");
    assert.equal(s.seeds.length, 1, "the workspace is not reseeded");
    assert.equal(s.bases[0], s.seeds[0]!.ref, "the change is read against the same merge seed");
    assert.deepEqual((await r.git.must(["rev-list", "--parents", "-n1", s.seeds[0]!.ref!])).trim().split(" ").slice(1), [r.clean, r.main]);

    // The PR head in the merge moved: the try starts again at a new seed.
    prHead = await r.git.commitMerge(await r.git.withFiles(`${r.clean}^{tree}`, [{ path: "d.txt", mode: "100644", content: "d\n" }], join(root, "index-head")), [r.base], "head\n", who);
    const again = await runCiFix(db, await running(), (await loadRun(db, open.id))!, deps);
    assert.equal(again.end === "outcome" && again.outcome, "pushed", JSON.stringify(again));
    assert.equal(s.turns[2]!.adopt, undefined, "the open call is not taken in a tree whose seed cannot be made again");
    assert.equal(s.seeds.length, 2);
    assert.notEqual(s.seeds[1]!.ref, s.seeds[0]!.ref);
    assert.equal(s.bases[1], s.seeds[1]!.ref, "the change is read against the new seed");
  } finally {
    await t.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("a clean merge the lint checks refuse runs the conflict session at the clean merge commit and pushes its fix as the merge", async () => {
  const root = mkdtempSync(join(tmpdir(), "merge-kinds-"));
  const t = await testDatabase();
  const db = await t.open({ app: true });
  try {
    const r = await repo(root);
    await putRepos(db, { name: "demo" });
    await db.prepare("INSERT INTO items (repo, number, kind, state, title, body, head_oid, head_repo) VALUES ('demo', 7, 'pr', 'OPEN', 't', 'b', ?, 'storytold/demo')").run(r.clean);
    await leased(db, "conflict", r.clean);
    const problem = "b.txt:1: TS2741: Property 'commandItems' is missing";
    const runLint = async (trigger: Task["trigger"], lintAnswers: boolean[]) => {
      const seeds: Seed[] = [], turns: TurnRequest[] = [], checked: GateInput[] = [], pushed: GateInput[] = [], linted: GateInput[] = [];
      const workspace: WorkspaceDeps = {
        async workspaceFor(_db, s, seed) { seeds.push(seed); return { id: "1", repo: s.item.repo, head: seed.ref! }; },
        async placeInputs() {},
        async readChange(_db, _ws, base) {
          // The session adapts the PR's own file to the default branch's change.
          const tree = await r.git.withFiles(`${base}^{tree}`, [{ path: "b.txt", mode: "100644", content: "y adapted\n" }], join(root, `index-${Math.random()}`));
          return { commit: await r.git.commit(tree, base, "adapted\n", who), diff: [{ path: "b.txt", status: "modified", patch: "diff --git a/b.txt b/b.txt\n" }] };
        },
        async releaseWorkspace() {},
      };
      const session: SessionDeps = {
        async turn(o) { turns.push(o); return { callId: String(turns.length), report: { outcome: "pushed", summary: "Adapt b.txt" } satisfies SessionReport, cost: 0 }; },
        taskState: async () => "running",
        workspace,
        recordGate: async () => {},
        inputs: {
          item: async () => ({ title: "Spanish numbers", body: "", comments: [] }), parts: async () => [], question: async () => null,
          prDiff: async () => ({ ok: true, text: "diff --git a/b.txt b/b.txt\n" }), ciLogs: async () => [], ownerStatements: async () => [],
        },
      };
      const seams = gateSeams(checked, pushed, r.git);
      const gd: GateDeps = { ...seams, lint: async (i) => { linted.push(i); return lintAnswers.shift() ? [{ step: "lint", code: "lint-script", path: "b.txt", line: 1, detail: "TS2741: Property 'commandItems' is missing" }] : []; } };
      const end = await runConflict(db, { ...task("conflict", r.clean), trigger }, run, { session, gate: gd, identity: async () => who, source: async () => r.side(r.clean), recordGate: async () => {} });
      return { end, seeds, turns, checked, pushed, linted };
    };

    // next() started it for an update's lint refusal at this default head: no second lint of the clean merge before the session.
    const started = await runLint({ lintRefused: { base: r.main, problems: [problem] } }, [false]);
    assert.equal(started.linted.length, 1, "only the session's change is linted");
    assert.equal(started.seeds[0]!.at, "merge-commit");
    const seed = started.seeds[0]!.ref!;
    assert.deepEqual((await r.git.must(["rev-list", "--parents", "-n1", seed])).trim().split(" ").slice(1), [r.clean, r.main], "the seed is the clean merge commit");
    assert.equal(await r.git.must(["cat-file", "blob", `${seed}:a.txt`]), "ONE\ntwo\nthree\n", "the seed holds the merged tree");
    assert.ok(started.turns[0]!.prompt.includes(problem), "the prompt lists the lint problems");
    assert.doesNotMatch(started.turns[0]!.prompt, /These files have conflict markers/);
    assert.equal(started.checked.length, 1, "the changed own diff goes to the push check");
    assert.match(started.checked[0]!.scopeSentence, /lint checks/);
    assert.ok(started.end.end === "outcome" && started.end.outcome === "pushed", JSON.stringify(started.end));
    assert.equal(started.end.result.mergedDefault, r.main);
    const sha = started.end.pushedHead!;
    assert.equal(sha, started.pushed[0]!.commit);
    assert.deepEqual((await r.git.must(["rev-list", "--parents", "-n1", sha])).trim().split(" ").slice(1), [r.clean, r.main], "the fix is pushed as the merge commit");
    assert.equal(await r.git.must(["cat-file", "blob", `${sha}:b.txt`]), "y adapted\n");

    // Started for anything else, the clean merge is pushed first; its lint refusal goes on to the same session.
    const found = await runLint({}, [true, false]);
    assert.equal(found.linted.length, 2, "one lint of the clean merge, then the session's change");
    assert.equal(found.linted[0]!.diff.length, 0, "the first lint is of the clean merge");
    assert.ok(found.turns[0]!.prompt.includes(problem), "the prompt lists the problems the clean merge's lint found");
    assert.ok(found.end.end === "outcome" && found.end.outcome === "pushed" && found.pushed.length === 1, JSON.stringify(found.end));
    // A trigger for an older default head is linted again too.
    const moved = await runLint({ lintRefused: { base: r.base, problems: ["old"] } }, [false]);
    assert.ok(moved.end.end === "outcome" && moved.end.outcome === "pushed" && moved.turns.length === 0, "a clean merge that passes now is pushed with no model");
  } finally {
    await t.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("a conflict run whose local git command is killed at its time limit ends as infra on the github layer; a real non-zero exit still fails as AutoCraft's own try", async () => {
  const root = mkdtempSync(join(tmpdir(), "merge-kinds-"));
  const t = await testDatabase();
  const db = await t.open({ app: true });
  try {
    const r = await repo(root);
    await putRepos(db, { name: "demo" });
    await db.prepare("INSERT INTO items (repo, number, kind, state, title, body, head_oid, head_repo) VALUES ('demo', 7, 'pr', 'OPEN', 't', 'b', ?, 'storytold/demo')").run(r.conflicting);
    await leased(db, "conflict", r.conflicting);
    const killed: ExecResult = { code: 1, stdout: "", stderr: "", signal: "SIGTERM", ms: 300_000 };
    const turns: TurnRequest[] = [];
    const session: SessionDeps = {
      async turn(o) { turns.push(o); return { callId: "1", report: { outcome: "pushed", summary: "Resolve a.txt" } satisfies SessionReport, cost: 0 }; },
      taskState: async () => "running",
      workspace: {
        workspaceFor: async () => { throw new Error("no workspace is started"); }, placeInputs: async () => {},
        readChange: async () => { throw new Error("no change is read"); }, releaseWorkspace: async () => {},
      },
      recordGate: async () => {},
      inputs: {
        item: async () => ({ title: "Spanish numbers", body: "", comments: [] }), parts: async () => [], question: async () => null,
        prDiff: async () => ({ ok: true, text: "" }), ciLogs: async () => [], ownerStatements: async () => [],
      },
    };
    /** Runs the conflict with git answering `answer` for the commands `pick` matches, and the real git for the rest; returns the end and every git command's arguments. */
    const conflictWith = async (pick: (args: string[]) => boolean, answer: ExecResult) => {
      const seen: string[][] = [];
      const wrapped: Exec = async (cmd, args, opts) => { seen.push(args); return cmd === "git" && pick(args) ? answer : await exec(cmd, args, opts); };
      const git = new Git(wrapped, root, "demo");
      const end = await runConflict(db, task("conflict", r.conflicting), run, {
        session, gate: gateSeams([], [], r.git), identity: async () => who, source: async () => ({ ...r.side(r.conflicting), git }),
      });
      return { end, seen };
    };
    const plainMergeBase = (args: string[]) => args.includes("merge-base") && !args.includes("--is-ancestor");

    const base = await conflictWith(plainMergeBase, killed);
    assert.ok(base.end.end === "infra" && base.end.layer === "github", "a killed merge-base is the github layer's, not a failed try");
    assert.match(base.end.error, /git merge-base failed: killed by SIGTERM/);
    assert.equal(turns.length, 0, "no session runs");

    const ancestor = await conflictWith((args) => args.includes("--is-ancestor"), killed);
    assert.ok(ancestor.end.end === "infra" && ancestor.end.layer === "github", "a killed ancestor check is not read as \"not an ancestor\"");
    assert.ok(!ancestor.seen.some(plainMergeBase), "no second merge-base starts after a killed ancestor check");

    const tree = await conflictWith((args) => args.includes("merge-tree"), killed);
    assert.ok(tree.end.end === "infra" && tree.end.layer === "github", "a killed merge-tree is not read as a conflict");
    assert.equal(turns.length, 0);

    const exit = await conflictWith(plainMergeBase, { code: 128, stdout: "", stderr: "fatal: not a valid object name\n" });
    assert.ok(exit.end.end === "outcome" && exit.end.outcome === "failed" && exit.end.own, "a real non-zero exit still fails the try as AutoCraft's own");
    assert.match(exit.end.why, /git merge-base failed: fatal: not a valid object name/);
  } finally {
    await t.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("a conflict resolved for a batch passes the same gate and goes to AutoCraft's own branch, as does one the PR's branch refuses; nothing reaches the PR's branch", async () => {
  const root = mkdtempSync(join(tmpdir(), "merge-kinds-"));
  const t = await testDatabase();
  const db = await t.open({ app: true });
  try {
    const r = await repo(root);
    await putRepos(db, { name: "demo" });
    await db.prepare("INSERT INTO items (repo, number, kind, state, title, body, head_oid, head_repo) VALUES ('demo', 7, 'pr', 'OPEN', 't', 'b', ?, 'storytold/demo')").run(r.conflicting);
    await leased(db, "conflict", r.conflicting);
    const workspace: WorkspaceDeps = {
      async workspaceFor(_db, s, seed) { return { id: "1", repo: s.item.repo, head: seed.ref! }; },
      async placeInputs() {},
      async readChange(_db, _ws, base) {
        const tree = await r.git.withFiles(`${base}^{tree}`, [{ path: "a.txt", mode: "100644", content: "uno\ntwo\nthree\n" }], join(root, `index-${Math.random()}`));
        return { commit: await r.git.commit(tree, base, "resolved\n", who), diff: [{ path: "a.txt", status: "modified", patch: "diff --git a/a.txt b/a.txt\n" }] };
      },
      async releaseWorkspace() {},
    };
    const session: SessionDeps = {
      async turn() { return { callId: "1", report: { outcome: "pushed", summary: "Resolve a.txt" } satisfies SessionReport, cost: 0 }; },
      taskState: async () => "running", workspace, recordGate: async () => {},
      inputs: {
        item: async () => ({ title: "Spanish numbers", body: "", comments: [] }), parts: async () => [], question: async () => null,
        prDiff: async () => ({ ok: true, text: "diff --git a/a.txt b/a.txt\n" }), ciLogs: async () => [], ownerStatements: async () => [],
      },
    };
    const checked: GateInput[] = [], pushed: GateInput[] = [];
    const kept: GateInput[] = [];
    const resolutionPush = async (_db: unknown, i: GateInput) => { kept.push(i); return { ok: true as const, head: i.commit, remote: "acme/demo", branch: "autocraft/resolved-7" }; };
    const forBatch = (head: string): Task => ({ ...task("conflict", head), trigger: { batchResolve: true } });
    const end = await runConflict(db, forBatch(r.conflicting), run, { session, gate: gateSeams(checked, pushed, r.git), resolutionPush, identity: async () => who, source: async () => r.side(r.conflicting) });

    assert.equal(pushed.length, 0, "nothing is pushed to the PR's branch");
    assert.equal(kept.length, 1, "the resolution is pushed to AutoCraft's own branch");
    assert.ok(end.end === "outcome" && end.outcome === "pushed" && !end.pushedHead && end.result.resolution?.remote === "acme/demo" && end.result.resolution.branch === "autocraft/resolved-7");
    assert.equal(checked.length, 1, "the resolution passed the push check");
    assert.ok(end.end === "outcome" && end.outcome === "pushed" && end.result.resolution);
    const sha = end.result.resolution.commit!;
    assert.equal(end.result.resolution.base, r.main);
    assert.equal((await r.git.must(["rev-parse", resolvedRef(7)])).trim(), sha, "the resolution is kept where the batch builds");
    assert.deepEqual((await r.git.must(["rev-list", "--parents", "-n1", sha])).trim().split(" ").slice(1), [r.conflicting, r.main]);
    assert.equal(await r.git.must(["cat-file", "blob", `${sha}:a.txt`]), "uno\ntwo\nthree\n");
    assert.equal((await resolutionAt(db, { repo: "demo", number: 7 }, r.conflicting))?.commit, sha, "the batch finds the resolution for the head");



    const clean = await runConflict(db, forBatch(r.clean), run, { session, gate: gateSeams(checked, pushed, r.git), resolutionPush, identity: async () => who, source: async () => r.side(r.clean) });
    assert.ok(clean.end === "outcome" && clean.outcome === "nothing-to-do" && clean.result.resolution?.commit === null, "a clean merge leaves the head as it is to the batch");
    assert.equal(endsWithoutProgress({ kind: "conflict", scope: null, pushes: true }, "nothing-to-do", clean.result), false, "it is no failed try");

    // A plain conflict task on a fork that allows no edits by maintainers pushes nothing and runs no model: the refusal is the head's
    // landing, and the resolution is made on AutoCraft's side next. One whose push GitHub refuses for good asks nobody either.
    await putRepos(db, { name: "demo" });
    await db.prepare("UPDATE items SET head_repo = 'someone/demo', maintainer_can_modify = 0 WHERE number = 7").run();
    const editsOff = await runConflict(db, task("conflict", r.conflicting), run, { session, gate: gateSeams(checked, pushed, r.git), resolutionPush, identity: async () => who, source: async () => r.side(r.conflicting) });
    assert.ok(editsOff.end === "outcome" && editsOff.outcome === "nothing-to-do" && editsOff.result.landing?.why === "push-denied");
    assert.equal(checked.length, 1, "no session ran");
    const deny: GateDeps = { ...gateSeams(checked, pushed, r.git), push: async () => ({ ok: false, denied: true, detail: "the fork does not allow edits by maintainers" }) };
    await db.prepare("UPDATE items SET maintainer_can_modify = 1 WHERE number = 7").run();
    const refused = await runConflict(db, task("conflict", r.conflicting), run, { session, gate: deny, resolutionPush, identity: async () => who, source: async () => r.side(r.conflicting) });
    assert.ok(refused.end === "outcome" && refused.outcome === "nothing-to-do" && refused.result.landing?.why === "push-denied" && !refused.result.resolution);
    assert.equal(kept.length, 1);

    // GitHub refusing AutoCraft's own branch for good (a ruleset on autocraft/* branches) fails the try, which counts towards
    // asking a person, instead of a retry that runs the session again forever.
    const ruleset = async () => ({ ok: false as const, denied: true as const, detail: "GitHub refused the push of autocraft/resolved-7" });
    const ownRefused = await runConflict(db, forBatch(r.conflicting), run, { session, gate: gateSeams(checked, pushed, r.git), resolutionPush: ruleset, identity: async () => who, source: async () => r.side(r.conflicting) });
    assert.ok(ownRefused.end === "outcome" && ownRefused.outcome === "failed" && !ownRefused.cannot && !ownRefused.own);
  } finally {
    await t.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("a car's conflict onto a base the build pods cannot have or unpack ends with nothing to do; a change of the PR's own they refuse stays the layer's failure", async () => {
  const root = mkdtempSync(join(tmpdir(), "merge-kinds-"));
  const t = await testDatabase();
  const db = await t.open({ app: true });
  try {
    const r = await repo(root);
    await putRepos(db, { name: "demo" });
    await db.prepare("INSERT INTO items (repo, number, kind, state, title, body, head_oid, head_repo) VALUES ('demo', 7, 'pr', 'OPEN', 't', 'b', ?, 'storytold/demo')").run(r.conflicting);
    await leased(db, "conflict", r.conflicting);
    const carTree = await r.git.withFiles(`${r.main}^{tree}`, [{ path: "c.txt", mode: "100644", content: "car\n" }], join(root, `index-${Math.random()}`));
    const car = await r.git.commitMerge(carTree, [r.main], "car\n", who);
    const workspace: WorkspaceDeps = {
      async workspaceFor(_db, s, seed) { return { id: "1", repo: s.item.repo, head: seed.ref! }; },
      async placeInputs() {},
      async readChange(_db, _ws, base) {
        const tree = await r.git.withFiles(`${base}^{tree}`, [{ path: "a.txt", mode: "100644", content: "uno\ntwo\nthree\n" }], join(root, `index-${Math.random()}`));
        return { commit: await r.git.commit(tree, base, "resolved\n", who), diff: [{ path: "a.txt", status: "modified", patch: "diff --git a/a.txt b/a.txt\n" }] };
      },
      async releaseWorkspace() {},
    };
    let turns = 0;
    const session: SessionDeps = {
      async turn() { turns++; return { callId: String(turns), report: { outcome: "pushed", summary: "Resolve a.txt" } satisfies SessionReport, cost: 0 }; },
      taskState: async () => "running", workspace, recordGate: async () => {},
      inputs: {
        item: async () => ({ title: "Spanish numbers", body: "", comments: [] }), parts: async () => [], question: async () => null,
        prDiff: async () => ({ ok: true, text: "diff --git a/a.txt b/a.txt\n" }), ciLogs: async () => [], ownerStatements: async () => [],
      },
    };
    const checked: GateInput[] = [], pushed: GateInput[] = [], kept: GateInput[] = [];
    const resolutionPush = async (_db: unknown, i: GateInput) => { kept.push(i); return { ok: true as const, head: i.commit, remote: "acme/demo", branch: "autocraft/resolved-7" }; };
    const onCar: Task = { ...task("conflict", r.conflicting), trigger: { batchResolve: true, base: car } };
    // The gate's lint as the real one ends: a build task on the pod's base with the change as its patch, which ran no step.
    const lintEndingWith = (summary: string): GateDeps => ({
      ...gateSeams(checked, pushed, r.git),
      async lint(input, d) {
        const id = await gateTaskOnce(d, {
          step: LINT_STEP, repo: "demo", number: 7, headSha: input.parents?.[0] ?? input.base, baseSha: r.main, requires: { os: "linux", toolchains: ["rust-stable"] },
          plan: [{ name: "clippy", cmd: ["true"], network: "none", timeoutSec: 60 }], patch: "diff --git a/a.txt b/a.txt\n",
        }, async () => false);
        await failQueuedTasks(d, [{ id, summary }], new Date().toISOString());
        await awaitBuildTask(d, id);
        const read = await readLint(d, id);
        assert.ok(read.kind === "infra-failed");
        throw read.source ? new SourceRefusedError("lint", read.reason, read.source) : new InfraError("lint", read.reason);
      },
    });
    const deps = { session, resolutionPush, identity: async () => who, source: async () => r.side(r.conflicting) };

    // Only in AutoCraft's clone (a dissolved car): no session runs, and the end names the base.
    const gone = await runConflict(db, onCar, run, { ...deps, gate: gateSeams(checked, pushed, r.git), onGitHub: async () => false });
    assert.ok(gone.end === "outcome" && gone.outcome === "nothing-to-do" && gone.result.carBase?.base === car && gone.result.carBase.why === "gone", JSON.stringify(gone));
    assert.equal(turns, 0, "no session runs onto a base the build pods cannot download");

    // On GitHub, but its tree breaks the unpack rules: the gate's build is refused at the source, and the try ends with nothing to do.
    const refusal = sourceFailure(new SourceRefused("symlink to an absolute path: /srv/app/node_modules"));
    const unbuildable = await runConflict(db, onCar, run, { ...deps, gate: lintEndingWith(refusal), onGitHub: async () => true });
    assert.ok(unbuildable.end === "outcome" && unbuildable.outcome === "nothing-to-do" && unbuildable.result.carBase?.base === car && unbuildable.result.carBase.why === "unbuildable", JSON.stringify(unbuildable));
    assert.match(unbuildable.result.carBase.detail, /symlink to an absolute path/);
    assert.equal(kept.length, 0, "no resolution is kept onto that base");

    // A download that found no commit: the base is given up only when GitHub itself has no such commit (and no live car will
    // push it); GitHub having it (a private repository's anonymous download, a car tip not pushed yet) is the layer's failure.
    const notFound = sourceFailure(await downloadAndExtract("https://example.invalid/x.tar.gz", join(root, "dl-missing"), 1 << 20, undefined,
      (async () => new Response(null, { status: 404 })) as unknown as typeof fetch).then(() => null, (e: unknown) => e));
    const unseen = await runConflict(db, onCar, run, { ...deps, gate: lintEndingWith(notFound), onGitHub: async () => true });
    assert.equal(unseen.end, "infra", JSON.stringify(unseen));
    let asks = 0;
    const goneSince = await runConflict(db, onCar, run, { ...deps, gate: lintEndingWith(notFound), onGitHub: async () => asks++ === 0 });
    assert.ok(goneSince.end === "outcome" && goneSince.outcome === "nothing-to-do" && goneSince.result.carBase?.why === "gone", JSON.stringify(goneSince));

    // The PR's own change refused by the build (its symlink is in the patch, not the source), or a download cut short, is the
    // layer's failure as before: the try is retried, and the base is not given up.
    for (const summary of ["patch refused: patch touches a symlink or special file", sourceFailure(new TarError("source download failed: HTTP 502"))]) {
      const own = await runConflict(db, onCar, run, { ...deps, gate: lintEndingWith(summary), onGitHub: async () => true });
      assert.equal(own.end, "infra", `${summary}: ${JSON.stringify(own)}`);
    }
    // An earlier conflict task of the item found that base cannot be built: a new one onto it ends with that finding before the
    // session, though its gate would now pass.
    const found = { summary: "base unbuildable", carBase: { base: car, why: "unbuildable" as const, detail: "symlink to an absolute path: /srv/app/node_modules" } };
    await db.prepare("INSERT INTO tasks (id, repo, number, kind, pushes, state, outcome, result, head_at_start, created_at, ended_at) VALUES (2, 'demo', 7, 'conflict', 1, 'done', 'nothing-to-do', ?, ?, ?, ?)")
      .run(JSON.stringify(found), r.conflicting, run.claimedAt, run.claimedAt);
    const [turnsBefore, keptBefore] = [turns, kept.length];
    const again = await runConflict(db, onCar, run, { ...deps, gate: gateSeams(checked, pushed, r.git), onGitHub: async () => true });
    assert.ok(again.end === "outcome" && again.outcome === "nothing-to-do" && again.result.carBase?.base === car && again.result.carBase.why === "unbuildable", JSON.stringify(again));
    assert.equal(again.result.carBase.detail, found.carBase.detail);
    assert.equal(turns, turnsBefore, "no session runs onto a base an earlier task found unbuildable");
    assert.equal(kept.length, keptBefore);
    // What the build pods report: a commit GitHub does not have is refused for good; a server error is not.
    const answer = (status: number) => (async () => new Response(status === 404 ? null : "busy", { status })) as unknown as typeof fetch;
    const missing = await downloadAndExtract("https://example.invalid/x.tar.gz", join(root, "dl-404"), 1 << 20, undefined, answer(404)).then(() => null, (e: unknown) => e);
    assert.ok(missing instanceof SourceRefused);
    const busy = await downloadAndExtract("https://example.invalid/x.tar.gz", join(root, "dl-502"), 1 << 20, undefined, answer(502)).then(() => null, (e: unknown) => e);
    assert.ok(busy instanceof TarError && !(busy instanceof SourceRefused));
  } finally {
    await t.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("a car's CI fix goes to AutoCraft's own branch with production-shaped deps: the session's gate never pushes to the PR's branch", async () => {
  const root = mkdtempSync(join(tmpdir(), "merge-kinds-"));
  const t = await testDatabase();
  const db = await t.open({ app: true });
  try {
    const r = await repo(root);
    const tipTree = await r.git.withFiles(`${r.main}^{tree}`, [{ path: "b.txt", mode: "100644", content: "y\n" }], join(root, `index-${Math.random()}`));
    // The car: the PR's head merged onto the default branch, the PR the car's last.
    const tip = await r.git.commitMerge(tipTree, [r.main, r.clean], "Merge pull request #7\n", who);
    await putRepos(db, { name: "demo" });
    await db.prepare("INSERT INTO items (repo, number, kind, state, title, body, head_oid, head_repo) VALUES ('demo', 7, 'pr', 'OPEN', 't', 'b', ?, 'storytold/demo')").run(r.clean);
    await leased(db, "ci-fix", r.clean);
    const workspace: WorkspaceDeps = {
      async workspaceFor(_db, s, seed) { return { id: "1", repo: s.item.repo, head: seed.ref! }; },
      async placeInputs() {},
      async readChange(_db, _ws, base) {
        const tree = await r.git.withFiles(`${base}^{tree}`, [{ path: "gen.txt", mode: "100644", content: "both\n" }], join(root, `index-${Math.random()}`));
        return { commit: await r.git.commit(tree, base, "fix\n", who), diff: [{ path: "gen.txt", status: "added", patch: "diff --git a/gen.txt b/gen.txt\n" }] };
      },
      async releaseWorkspace() {},
    };
    const checked: GateInput[] = [], pushed: GateInput[] = [], kept: GateInput[] = [];
    const seams = gateSeams(checked, pushed, r.git);
    // As src/runner/core-steps.ts runs a kind: the session's gate is the whole gate, whose push goes to the PR's branch.
    const session: SessionDeps = {
      async turn() { return { callId: "1", report: { outcome: "pushed", summary: "Regenerate gen.txt" } satisfies SessionReport, cost: 0 }; },
      taskState: async () => "running", workspace, recordGate: async () => {},
      gate: (d, input) => gate(d, input, seams),
      inputs: {
        item: async () => ({ title: "t", body: "", comments: [] }), parts: async () => [], question: async () => null,
        prDiff: async () => ({ ok: true, text: "" }), ciLogs: async () => [], ownerStatements: async () => [],
      },
    };
    const carFixPush = async (_db: unknown, i: GateInput) => { kept.push(i); return { ok: true as const, head: i.commit, remote: "acme/demo", branch: "autocraft/car-fix-7" }; };
    const fixTask: Task = { ...task("ci-fix", r.clean), trigger: { failingChecks: ["docs"], failingTests: ["check:docs"], ciAt: tip, carFix: { car: 3, tip, base: r.main } } };
    const end = await runCiFix(db, fixTask, run, { session, gate: seams, carFixPush, source: async () => r.side(r.clean) });
    assert.equal(pushed.length, 0, "nothing is pushed to the PR's branch");
    assert.equal(kept.length, 1, "the fix goes to AutoCraft's own branch");
    assert.ok(end.end === "outcome" && end.outcome === "pushed" && !end.pushedHead && end.result.carFix?.branch === "autocraft/car-fix-7", "no pushed head of the PR");
    const fix = end.end === "outcome" && end.outcome === "pushed" ? end.result.carFix!.commit : "";
    assert.equal((await r.git.must(["rev-parse", `${fix}^1`])).trim(), tip, "the fix is a commit on the car's tip");
    assert.equal((await carFixesAt(db, item, r.clean))[0]?.commit, fix, "the car builder finds the fix for the PR's head");
  } finally {
    await t.close();
    rmSync(root, { recursive: true, force: true });
  }
});

/** An approved PR at h1 over the real item and task tables, with GitHub's mergeability `mergeable` and green CI. */
function conflictWorld(mergeable: "conflicting" | "unknown", defaultHead: string | null = null) {
  const T0 = "2026-11-29T10:00:00.000Z";
  const at = (min: number) => new Date(Date.parse(T0) + min * 60_000).toISOString();
  const pr: ItemKey = { repo: "org/app", number: 1 };
  const runs = new Map<number, TaskRun>();
  const route = { first: null, ready: true };
  const deps: Partial<ReduceDeps> = {
    itemKindOf: async () => "pr",
    loadTaskRuns: async (db, taskId) => ({ task: await loadTask(db, taskId), runs: structuredClone([...runs.values()].filter((r) => r.taskId === taskId).sort((a, b) => a.id - b.id)) }),
    emit: async () => {},
    loadFacts: async (db, item, now) => {
      const row = await loadItemRow(db, item);
      if (!row) return null;
      const head = "h1";
      const tasks = await tasksOf(db, item);
      const live = tasks.filter((t) => t.state === "queued" || t.state === "running");
      const pushing = live.find((t) => t.pushes);
      return {
        kind: "pr", item, row, now, question: await openQuestion(db, item),
        live: { pushing: pushing ? { task: pushing, claimed: pushing.state === "running" } : null, readOnly: live.filter((t) => !t.pushes).map((t) => ({ task: t, claimed: t.state === "running" })) },
        tries: await triesAt(db, item, head, row.triesSince),
        runner: { review: route, fix: route, "ci-fix": route, conflict: route, implement: route, do: route }, ownRunners: {}, repins: {},
        pods: { workspace: true, build: true }, paused: {}, infra: {},
        github: { state: "open", draft: false, head, base: "main", defaultBranch: "main", defaultHead, author: "alice", authorActiveAt: null, fork: false, maintainerCanModify: true },
        landing: { to: "branch", why: null, resolution: null },
        redMain: null,
        ci: { head, state: "green", total: 1, running: 0, failing: [], failingChecks: [], failingRunIds: [], transient: false, rerunsAtHead: 0, noNewFailures: true, forkRunsAwaiting: false, forkApprovalRefused: null, touchesWorkflows: false },
        review: reviewFacts(row, head, tasks, ownEdges([], tasks)),
        merge: { batch: null, place: null, mergeable, inFlight: null, refused: null, approverCanWrite: true, humanRule: null, ejected: null },
      } satisfies Facts;
    },
  };
  return { T0, at, pr, runs, deps };
}

test("a conflicting PR whose update fails starts a conflict task and asks nothing", async () => {
  const db = await connectDb(":memory:");
  const { T0, at, pr, runs, deps } = conflictWorld("conflicting");
  try {
    // Approved for merge at h1 and a final review covers it: the conflict is all that stands before the merge.
    await reduceItem(db, { item: pr, at: T0, key: "comment:m1", kind: "command", by: { login: "mira", at: T0, via: "github" }, commands: [{ word: "merge", fullReview: false }], text: "merge" }, deps);
    const review = await insertTask(db, { item: pr, kind: "review", scope: "final", pushes: false, instruction: null, trigger: {}, requestedBy: null, headAtStart: "h1" }, at(1));
    for (const t of await tasksOf(db, pr)) if (t.id !== review.id) await moveTask(db, t.id, ["queued", "running"], { state: "cancelled", at: at(1) });
    await moveTask(db, review.id, ["queued"], { state: "done", at: at(1), outcome: "replied", result: { summary: "fine" } });
    await recheckItem(db, pr, at(2), "recheck", { deps });
    const update = (await tasksOf(db, pr)).find((t) => t.kind === "update");
    assert.ok(update, "the conflict first starts the harness update");

    runs.set(901, { ...run, id: 901, taskId: update.id, runner: null, endedAt: at(3), end: { end: "outcome", outcome: "failed", why: "main does not merge cleanly: conflicts in a.txt" } });
    const r = await reduceItem(db, { item: pr, at: at(3), kind: "run-ended", taskId: update.id, runId: 901 }, deps);
    const tasks = await tasksOf(db, pr);
    assert.notEqual(r.after, "asking");
    assert.equal(await openQuestion(db, pr), null, "a conflict is no question for a person");
    assert.equal(tasks.filter((t) => t.kind === "update").length, 1, "the update is not tried again");
    assert.ok(tasks.some((t) => t.kind === "conflict" && (t.state === "queued" || t.state === "running")), "a conflict task starts");
  } finally {
    await db.close();
  }
});

test("an update that finds the default branch not merging cleanly starts a conflict task while GitHub does not call the PR conflicting", async () => {
  const db = await connectDb(":memory:");
  const { T0, at, pr, runs, deps } = conflictWorld("unknown", "m1");
  try {
    await reduceItem(db, { item: pr, at: T0, key: "comment:m1", kind: "command", by: { login: "mira", at: T0, via: "github" }, commands: [{ word: "merge", fullReview: false }], text: "merge" }, deps);
    const review = await insertTask(db, { item: pr, kind: "review", scope: "final", pushes: false, instruction: null, trigger: {}, requestedBy: null, headAtStart: "h1" }, at(1));
    for (const t of await tasksOf(db, pr)) if (t.id !== review.id) await moveTask(db, t.id, ["queued", "running"], { state: "cancelled", at: at(1) });
    await moveTask(db, review.id, ["queued"], { state: "done", at: at(1), outcome: "replied", result: { summary: "fine" } });
    // The update a CI fix that found the failure not the PR's asked for, ending on an unclean merge of the default branch.
    const update = await insertTask(db, { item: pr, kind: "update", scope: null, pushes: true, instruction: null, trigger: { notOurs: { main: "m1" } }, requestedBy: null, headAtStart: "h1" }, at(2));
    await moveTask(db, update.id, ["queued"], { state: "running", at: at(2) });
    // It fetched main at m2, while the stored default head is still m1.
    const unclean = { summary: "main at m2 does not merge cleanly: conflicts in a.txt. A conflict fix merges it.", unclean: { base: "m2", files: ["a.txt"] } };
    runs.set(901, { ...run, id: 901, taskId: update.id, runner: null, endedAt: at(3), end: { end: "outcome", outcome: "nothing-to-do", result: unclean } });
    const r = await reduceItem(db, { item: pr, at: at(3), kind: "run-ended", taskId: update.id, runId: 901 }, deps);
    assert.notEqual(r.after, "asking");
    assert.equal(await openQuestion(db, pr), null, "no failed-twice question");
    const conflict = (await tasksOf(db, pr)).find((t) => t.kind === "conflict" && (t.state === "queued" || t.state === "running"));
    assert.ok(conflict, "a conflict task starts");
    assert.equal((await triesAt(db, pr, "h1", null)).update?.unclean?.from, "m1", "the unclean end keeps the default head the update was started for");

    // The default branch moved on and the conflict task finds the branch holding it: the item goes on, with no second conflict task.
    await moveTask(db, conflict.id, ["queued"], { state: "running", at: at(4) });
    runs.set(902, { ...run, id: 902, taskId: conflict.id, endedAt: at(5), end: { end: "outcome", outcome: "nothing-to-do", result: { summary: "The branch already holds main at m2.", mergedDefault: "m2" } } });
    const after = await reduceItem(db, { item: pr, at: at(5), kind: "run-ended", taskId: conflict.id, runId: 902 }, deps);
    assert.notEqual(after.after, "asking");
    assert.equal(await openQuestion(db, pr), null);
    assert.equal((await tasksOf(db, pr)).filter((t) => t.kind === "conflict").length, 1, "no second conflict task");
  } finally {
    await db.close();
  }
});

test("an update whose clean merge the lint checks refuse starts a conflict task with the problems; two conflict ends that change nothing ask failed-twice", async () => {
  const db = await connectDb(":memory:");
  const { T0, at, pr, runs, deps } = conflictWorld("unknown", "m1");
  try {
    await reduceItem(db, { item: pr, at: T0, key: "comment:m1", kind: "command", by: { login: "mira", at: T0, via: "github" }, commands: [{ word: "merge", fullReview: false }], text: "merge" }, deps);
    const review = await insertTask(db, { item: pr, kind: "review", scope: "final", pushes: false, instruction: null, trigger: {}, requestedBy: null, headAtStart: "h1" }, at(1));
    for (const t of await tasksOf(db, pr)) if (t.id !== review.id) await moveTask(db, t.id, ["queued", "running"], { state: "cancelled", at: at(1) });
    await moveTask(db, review.id, ["queued"], { state: "done", at: at(1), outcome: "replied", result: { summary: "fine" } });
    const update = await insertTask(db, { item: pr, kind: "update", scope: null, pushes: true, instruction: null, trigger: { notOurs: { main: "m1" } }, requestedBy: null, headAtStart: "h1" }, at(2));
    await moveTask(db, update.id, ["queued"], { state: "running", at: at(2) });
    const problem = "test/mcp-command-busy.test.ts:13: TS2741: Property 'commandItems' is missing";
    const lint = { summary: "main at m1 merges cleanly, but the merged tree fails the lint checks.", unclean: { base: "m1", files: [], problems: [problem] } };
    runs.set(901, { ...run, id: 901, taskId: update.id, runner: null, endedAt: at(3), end: { end: "outcome", outcome: "nothing-to-do", result: lint } });
    const r = await reduceItem(db, { item: pr, at: at(3), kind: "run-ended", taskId: update.id, runId: 901 }, deps);
    assert.notEqual(r.after, "asking");
    assert.equal(await openQuestion(db, pr), null, "no question");
    const live = () => tasksOf(db, pr).then((ts) => ts.find((t) => t.kind === "conflict" && (t.state === "queued" || t.state === "running")));
    const first = await live();
    assert.ok(first, "a conflict task starts");
    assert.deepEqual(first.trigger.lintRefused, { base: "m1", problems: [problem] }, "it carries the lint problems");
    assert.equal(first.instruction, null, "the problems are not a person's instruction");

    // Two conflict sessions that change nothing: the problems stay, and the second end asks failed-twice.
    const nothing = async (taskId: number, runId: number, min: number) => {
      await moveTask(db, taskId, ["queued"], { state: "running", at: at(min) });
      runs.set(runId, { ...run, id: runId, taskId, endedAt: at(min + 1), end: { end: "outcome", outcome: "nothing-to-do", result: { summary: "Nothing to change." } } });
      return await reduceItem(db, { item: pr, at: at(min + 1), kind: "run-ended", taskId, runId }, deps);
    };
    await nothing(first.id, 902, 4);
    assert.equal((await triesAt(db, pr, "h1", null)).update?.unclean?.problems?.[0], problem, "a conflict that changed nothing keeps the problems");
    const second = await live();
    assert.ok(second && second.id !== first.id, "a second conflict task starts");
    const after = await nothing(second.id, 903, 10);
    assert.equal(after.after, "asking");
    assert.equal((await openQuestion(db, pr))?.kind, "failed-twice");
  } finally {
    await db.close();
  }
});

test("a conflict for a lint refusal that finds the branch cannot take the merge ends the update's hold", async () => {
  const db = await connectDb(":memory:");
  const T0 = "2026-11-29T10:00:00.000Z";
  const at = (min: number) => new Date(Date.parse(T0) + min * 60_000).toISOString();
  const pr = { repo: "demo", number: 7 };
  try {
    const problems = ["b.txt:1: TS2741: Property 'commandItems' is missing"];
    const update = await insertTask(db, { item: pr, kind: "update", scope: null, pushes: true, instruction: null, trigger: {}, requestedBy: null, headAtStart: "h1" }, at(1));
    await moveTask(db, update.id, ["queued"], { state: "done", at: at(2), outcome: "nothing-to-do", result: { summary: "lint", unclean: { base: "m1", files: [], problems } } });
    assert.deepEqual((await triesAt(db, pr, "h1", null)).update?.unclean?.problems, problems);
    const conflict = await insertTask(db, { item: pr, kind: "conflict", scope: null, pushes: true, instruction: null, trigger: { lintRefused: { base: "m1", problems } }, requestedBy: null, headAtStart: "h1" }, at(3));
    const landing = { why: "push-denied" as const, detail: "the branch is on the author's fork, which does not allow edits by maintainers" };
    await moveTask(db, conflict.id, ["queued"], { state: "done", at: at(4), outcome: "nothing-to-do", result: { summary: "Nothing was pushed.", landing } });
    assert.equal((await triesAt(db, pr, "h1", null)).update?.unclean, undefined, "the merge batch takes the merge on AutoCraft's side");
  } finally {
    await db.close();
  }
});

test("a queued PR the train finds not merging onto a car's base gets one conflict task onto that base, and goes back to the queue once resolved or once that base takes no resolution", async () => {
  const db = await connectDb(":memory:");
  const T0 = "2026-11-29T10:00:00.000Z";
  const at = (min: number) => new Date(Date.parse(T0) + min * 60_000).toISOString();
  const pr: ItemKey = { repo: "org/app", number: 2 };
  const head = "h1", base = "c".repeat(40);
  let resolution: { commit: string; base: string; at: string } | null = null;
  const route = { first: null, ready: true };
  const deps: Partial<ReduceDeps> = {
    itemKindOf: async () => "pr",
    emit: async () => {},
    loadFacts: async (db, item, now) => {
      const row = await loadItemRow(db, item);
      if (!row) return null;
      const tasks = await tasksOf(db, item);
      const live = tasks.filter((t) => t.state === "queued" || t.state === "running");
      const pushing = live.find((t) => t.pushes);
      const r = row.mergeRefused?.head === head ? row.mergeRefused : null;
      return {
        kind: "pr", item, row, now, question: await openQuestion(db, item),
        live: { pushing: pushing ? { task: pushing, claimed: pushing.state === "running" } : null, readOnly: live.filter((t) => !t.pushes).map((t) => ({ task: t, claimed: t.state === "running" })) },
        tries: await triesAt(db, item, head, row.triesSince),
        runner: { review: route, fix: route, "ci-fix": route, conflict: route, implement: route, do: route }, ownRunners: {}, repins: {},
        pods: { workspace: true, build: true }, paused: {}, infra: {},
        github: { state: "open", draft: false, head, base: "main", defaultBranch: "main", defaultHead: null, author: "alice", authorActiveAt: null, fork: false, maintainerCanModify: true },
        landing: resolution ? { to: "own-side", why: null, resolution } : { to: "branch", why: null, resolution: null },
        redMain: null,
        ci: { head, state: "green", total: 1, running: 0, failing: [], failingChecks: [], failingRunIds: [], transient: false, rerunsAtHead: 0, noNewFailures: true, forkRunsAwaiting: false, forkApprovalRefused: null, touchesWorkflows: false },
        review: reviewFacts(row, head, tasks, ownEdges([], tasks)),
        merge: {
          batch: null, place: null, mergeable: "mergeable", inFlight: null, refused: r, approverCanWrite: true, humanRule: null, ejected: null,
          ...(r?.conflict ? { unbuildable: unbuildableBase(tasks, await questionsOf(db, item), r.conflict.main, head, null) } : {}),
        },
      } satisfies Facts;
    },
  };
  try {
    await reduceItem(db, { item: pr, at: T0, key: "comment:m1", kind: "command", by: { login: "mira", at: T0, via: "github" }, commands: [{ word: "merge", fullReview: false }], text: "merge" }, deps);
    const review = await insertTask(db, { item: pr, kind: "review", scope: "final", pushes: false, instruction: null, trigger: {}, requestedBy: null, headAtStart: head }, at(1));
    for (const t of await tasksOf(db, pr)) if (t.id !== review.id) await moveTask(db, t.id, ["queued", "running"], { state: "cancelled", at: at(1) });
    await moveTask(db, review.id, ["queued"], { state: "done", at: at(1), outcome: "replied", result: { summary: "fine" } });
    const queued = await recheckItem(db, pr, at(2), "recheck", { deps });
    assert.equal(queued.next.type, "merge", "green and covered: the PR waits in the merge queue");

    const needs = { item: pr, at: at(3), kind: "merge-event" as const, event: { kind: "needs-resolution" as const, item: pr, head, base } };
    const r = await reduceItem(db, needs, deps);
    assert.ok(r.next.type === "start-task" && r.next.task.kind === "conflict", r.next.why);
    assert.equal(r.next.task.trigger.batchResolve, true);
    assert.equal(r.next.task.trigger.base, base, "the resolution is made onto the car's base");
    assert.equal((await loadItemRow(db, pr))?.mergeQueued, null, "out of the queue while it is resolved");
    // The train tells it again while the conflict task runs: still one conflict task.
    await reduceItem(db, { ...needs, at: at(4) }, deps);
    await recheckItem(db, pr, at(5), "recheck", { deps });
    assert.equal((await tasksOf(db, pr)).filter((t) => t.kind === "conflict").length, 1);

    // The resolution onto that base is made: back to the queue, with no second conflict task.
    const conflict = (await tasksOf(db, pr)).find((t) => t.kind === "conflict")!;
    await moveTask(db, conflict.id, ["queued", "running"], { state: "done", at: at(6), outcome: "pushed", result: { summary: "resolved" } });
    resolution = { commit: "r".repeat(40), base, at: at(6) };
    const back = await recheckItem(db, pr, at(7), "recheck", { deps });
    assert.equal(back.next.type, "merge", back.next.why);
    assert.equal((await tasksOf(db, pr)).filter((t) => t.kind === "conflict").length, 1);

    // A later car's base cannot take a resolution (a dissolved car, or a tree the build pods refuse): its conflict task ends with
    // nothing to do, the refusal onto that base ends, and the PR is back in the queue with no conflict started onto it again.
    // The train asking onto that same base again starts no conflict task: the maintainers are asked once, and a third time
    // neither starts one nor asks again. Such ends are no stalled tries of the PR's: another base after two of them still gets
    // a conflict task, not a question to the author.
    const detail = "symlink to an absolute path: /srv/app/node_modules";
    for (const [i, later] of ["d".repeat(40), "e".repeat(40)].entries()) {
      const t0 = 8 + i * 4;
      const asked = await reduceItem(db, { ...needs, at: at(t0), event: { ...needs.event, base: later } }, deps);
      assert.ok(asked.next.type === "start-task" && asked.next.task.trigger.base === later, asked.next.why);
      const onLater = (await tasksOf(db, pr)).find((t) => t.kind === "conflict" && t.trigger.base === later)!;
      assert.ok(await moveTask(db, onLater.id, ["queued"], { state: "running", at: at(t0 + 1) }));
      const tried = await insertRun(db, { taskId: onLater.id, try: 1, runner: { login: "maint", helper: null }, callId: null, workspaceId: null, claimedAt: at(t0 + 1) });
      assert.ok(await endRun(db, tried.id, { end: "outcome", outcome: "nothing-to-do", result: { summary: "base unbuildable", carBase: { base: later, why: "unbuildable", detail } } }, { at: at(t0 + 2) }));
      const ended = await reduceItem(db, { item: pr, at: at(t0 + 2), kind: "run-ended", taskId: onLater.id, runId: tried.id }, deps);
      assert.equal((await loadTask(db, onLater.id))?.state, "done", "the try is not retried");
      assert.equal((await loadItemRow(db, pr))?.mergeRefused, null, "the refusal onto that base ends");
      assert.equal(ended.next.type, "merge", ended.next.why);
      await recheckItem(db, pr, at(t0 + 3), "recheck", { deps });
      assert.equal((await tasksOf(db, pr)).filter((t) => t.kind === "conflict").length, 2 + i, "no conflict starts onto that base again");

      const again = await reduceItem(db, { ...needs, at: at(t0 + 3), event: { ...needs.event, base: later } }, deps);
      assert.equal(again.next.type, "ask", again.next.why);
      assert.equal((await tasksOf(db, pr)).filter((t) => t.kind === "conflict").length, 2 + i, "the same base again starts no conflict task");
      const q = await openQuestion(db, pr);
      assert.ok(q?.cause.kind === "cannot" && q.cause.rule === "base-unbuildable" && q.cause.base === later, JSON.stringify(q?.cause));
      const questions = (await questionsOf(db, pr)).length;
      await reduceItem(db, { ...needs, at: at(t0 + 3.5), event: { ...needs.event, base: later } }, deps);
      await recheckItem(db, pr, at(t0 + 3.5), "recheck", { deps });
      assert.equal((await tasksOf(db, pr)).filter((t) => t.kind === "conflict").length, 2 + i, "nor does it a third time");
      assert.equal((await questionsOf(db, pr)).length, questions, "the maintainers are asked once");
    }
    const third = await reduceItem(db, { ...needs, at: at(20), event: { ...needs.event, base: "f".repeat(40) } }, deps);
    assert.ok(third.next.type === "start-task" && third.next.task.kind === "conflict", `no question to the author: ${third.next.type} ${third.next.why}`);
    assert.equal(await openQuestion(db, pr), null);
  } finally {
    await db.close();
  }
});

test("a question these kinds report is read as commands; one whose commands do not read is answered in words, and one with no text fails the try", () => {
  const asked = reportEnd({ outcome: "needs-decision", summary: "Two ways", question: { kind: "decision", text: "Keep the new name?", recommendation: ["drop 2"] as never, options: [] } }, "org/app");
  assert.ok(asked.end === "outcome" && asked.outcome === "needs-decision");
  assert.deepEqual(asked.result.question?.recommendation, [{ word: "drop", part: 2 }]);
  const unreadable = reportEnd({ outcome: "needs-decision", summary: "Two ways", question: { kind: "decision", text: "Keep it?", recommendation: [42] as never, options: [] } }, "org/app");
  assert.ok(unreadable.end === "outcome" && unreadable.outcome === "needs-decision");
  assert.deepEqual(unreadable.result.question?.recommendation, []);
  const textless = reportEnd({ outcome: "needs-decision", summary: "Two ways", question: { kind: "decision", recommendation: ["drop 2"] as never, options: [] } as never }, "org/app");
  assert.equal(textless.end === "outcome" && textless.outcome, "failed");
});
