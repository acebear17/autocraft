// The harness merge kinds (design 3.3) on a real git clone: a clean update is pushed as a merge commit with no model call; a
// conflicting update fails its try, naming the files; a conflict task seeds the item session at the merge commit with markers,
// sends markers left behind back to the session, and pushes the resolved tree as the merge commit. Through the reducer, a
// failed update on a conflicting PR starts `conflict` and asks nothing; a question these kinds report must read as commands.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { EMPTY_TREE, exec, Git } from "../src/github/git.ts";
import { gate, type GateDeps } from "../src/task/gate.ts";
import type { GateInput, SessionReport, Task, TaskRun } from "../src/task/contract.ts";
import type { SessionDeps, TurnRequest } from "../src/task/session.ts";
import type { Seed, WorkspaceDeps } from "../src/task/workspace.ts";
import { resolvedRef, runConflict } from "../src/task/kinds/conflict.ts";
import { runCiFix } from "../src/task/kinds/ci-fix.ts";
import type { TreeReader } from "../src/task/protected.ts";
import { defaultHeadOf, reportEnd, runUpdate, updateKind, type MergeSide, type MergeSource } from "../src/task/kinds/update.ts";
import { TAKEOVER_BEHIND_COMMITS } from "../src/task/takeover-text.ts";
import type { Facts, ItemKey } from "../src/item/contract.ts";
import { recheckItem, reduceItem, type ReduceDeps } from "../src/item/reduce.ts";
import { ownEdges, reviewFacts } from "../src/item/facts.ts";
import { loadItemRow, openQuestion } from "../src/data/item/index.ts";
import { endRun, endsWithoutProgress, insertRun, insertTask, loadRun, loadTask, moveTask, pinMergedDefault, stopsOfRuns, tasksOf, triesAt } from "../src/data/task/index.ts";
import { saveSettings } from "../src/data/control/settings.ts";
import { failQueuedTasks } from "../src/data/build/index.ts";
import { awaitBuildTask, gateTaskOnce, LINT_STEP, SourceRefusedError } from "../src/task/build-check.ts";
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

test("a clean update needs no model and pushes a merge commit; a conflict fails the update try; a refused push or lint is no fault of AutoCraft's own", async () => {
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
    const lint = await runUpdate(db, task("update", r.clean), run, { ...deps, gate: { ...deps.gate, lint: async () => [{ step: "lint", code: "clippy", detail: "unused import" }] }, source: async () => r.side(r.clean) });
    assert.ok(lint.end === "outcome" && lint.outcome === "failed" && !lint.own && !lint.cannot);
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
    assert.equal(gated.length, 1);

    // A change to lines the merge brought in that the head already holds makes no difference there: the same cannot.
    edits.push({ "a.txt": "one\n" });
    const same = await runCiFix(db, fixTask, run, deps);
    assert.ok(same.end === "outcome" && same.outcome === "failed");
    assert.match(same.why, /makes no difference/);
    assert.equal(same.cannot?.rule, "fork-workflows");
    assert.match(same.cannot?.detail ?? "", /makes no difference/);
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

    // Same cut-turn conflict note, followed by a failed outcome that reads no change: the stale conflict note must not become a cannot.
    edits.push({ "a.txt": "ONE!\n" });
    let reportTurns = 0;
    const reportingFailed: SessionDeps = {
      ...session,
      async turn(o: TurnRequest) {
        prompts.push(o.prompt);
        if (reportTurns++ === 0) return { callId: "1", report: null, cost: 0, stopped: { limit: "turns", error: "cut", lastText: null } };
        return { callId: "1", report: { outcome: "failed", summary: "the tests still fail" } satisfies SessionReport, cost: 0 };
      },
    };
    const reportedEnd = await runCiFix(db, fixTask, run, { ...deps, session: reportingFailed });
    assert.ok(reportedEnd.end === "outcome" && reportedEnd.outcome === "failed", JSON.stringify(reportedEnd));
    assert.equal(reportedEnd.cannot, undefined, "a failed report after a cut turn's conflict note is no fork-workflows cannot");
    assert.equal(edits.length, 0);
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
function conflictWorld(mergeable: "conflicting" | "unknown") {
  const T0 = "2026-11-29T10:00:00.000Z";
  const at = (min: number) => new Date(Date.parse(T0) + min * 60_000).toISOString();
  const pr: ItemKey = { repo: "org/app", number: 1 };
  const runs = new Map<number, TaskRun>();
  const route = { first: null, ready: true };
  const deps: Partial<ReduceDeps> = {
    itemKindOf: async () => "pr",
    loadRun: async (_db, id) => structuredClone(runs.get(id) ?? null),
    newestRunOf: async (_db, taskId) => { const r = [...runs.values()].filter((x) => x.taskId === taskId).sort((a, b) => b.id - a.id)[0]; return r ? { id: r.id, open: r.endedAt === null } : null; },
    taskStops: async (_db, taskId, ex) => stopsOfRuns([...runs.values()].filter((r) => r.taskId === taskId), ex),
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
        github: { state: "open", draft: false, head, base: "main", defaultBranch: "main", defaultHead: null, author: "alice", authorActiveAt: null, fork: false, maintainerCanModify: true },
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
  const { T0, at, pr, runs, deps } = conflictWorld("unknown");
  try {
    await reduceItem(db, { item: pr, at: T0, key: "comment:m1", kind: "command", by: { login: "mira", at: T0, via: "github" }, commands: [{ word: "merge", fullReview: false }], text: "merge" }, deps);
    const review = await insertTask(db, { item: pr, kind: "review", scope: "final", pushes: false, instruction: null, trigger: {}, requestedBy: null, headAtStart: "h1" }, at(1));
    for (const t of await tasksOf(db, pr)) if (t.id !== review.id) await moveTask(db, t.id, ["queued", "running"], { state: "cancelled", at: at(1) });
    await moveTask(db, review.id, ["queued"], { state: "done", at: at(1), outcome: "replied", result: { summary: "fine" } });
    // The update a CI fix that found the failure not the PR's asked for, ending on an unclean merge of the default branch.
    const update = await insertTask(db, { item: pr, kind: "update", scope: null, pushes: true, instruction: null, trigger: { notOurs: { main: "m1" } }, requestedBy: null, headAtStart: "h1" }, at(2));
    await moveTask(db, update.id, ["queued"], { state: "running", at: at(2) });
    const unclean = { summary: "main at m1 does not merge cleanly: conflicts in a.txt. A conflict fix merges it.", unclean: { base: "m1", files: ["a.txt"] } };
    runs.set(901, { ...run, id: 901, taskId: update.id, runner: null, endedAt: at(3), end: { end: "outcome", outcome: "nothing-to-do", result: unclean } });
    const r = await reduceItem(db, { item: pr, at: at(3), kind: "run-ended", taskId: update.id, runId: 901 }, deps);
    assert.notEqual(r.after, "asking");
    assert.equal(await openQuestion(db, pr), null, "no failed-twice question");
    const conflict = (await tasksOf(db, pr)).find((t) => t.kind === "conflict" && (t.state === "queued" || t.state === "running"));
    assert.ok(conflict, "a conflict task starts");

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
        merge: { batch: null, place: null, mergeable: "mergeable", inFlight: null, refused: r, approverCanWrite: true, humanRule: null, ejected: null },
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
    // Such ends are no stalled tries of the PR's: another base after two of them still gets a conflict task, not a question
    // to the author.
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
