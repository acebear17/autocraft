// A gate build task asked for again with the same input (a run that starts again after a runner restart) is the task queued
// before: while it is open, and after it finished when the gate's own read of it is a clear pass. A new input, or a task that
// failed, was cancelled or reads as anything but a pass, gets a new task.
import assert from "node:assert/strict";
import { test } from "node:test";
import { connectDb } from "./helpers/raw-db.ts";
import { putRepos } from "./helpers/repos.ts";
import { createTaskOnce } from "../src/build/tasks.ts";
import { cancelTasks, loadTasks } from "../src/data/build/index.ts";
import type { NewTask } from "../src/data/build/index.ts";
import { awaitBuildTask, BUILD_CHECK_STEP, gateTaskOnce, LINT_STEP, readBuildTest } from "../src/task/build-check.ts";
import { JobScope } from "../src/runner/job-scope.ts";
import { readLint } from "../src/task/lint/index.ts";

const HEAD = "a".repeat(40);
const PATCH = "diff --git a/x b/x\n--- a/x\n+++ b/x\n@@ -1 +1 @@\n-a\n+b\n";

const input = (step: string, patch: string, jobId: number | null = null): NewTask => ({
  jobId, step, repo: "open-app", number: 7, headSha: HEAD, baseSha: HEAD, requires: { os: "linux", toolchains: ["rust-stable"] },
  plan: [{ name: "t", cmd: ["true"], network: "none", timeoutSec: 60 }], patch,
});

test("a gate build task asked for again with the same input is the earlier task while open or passed; a new patch, a failure or a cancel queues a new one", async () => {
  const db = await connectDb(":memory:");
  await putRepos(db, { name: "open-app", visibility: "public" });
  const buildPassed = async (id: number): Promise<boolean> => (await readBuildTest(db, (await loadTasks(db, [id])).get(id)!)).kind === "passed";
  const lintPassed = async (id: number): Promise<boolean> => {
    const r = await readLint(db, id);
    return r.kind === "result" && !r.formatDiff && !r.findings.length;
  };
  const once = async (patch: string, o: { step?: string; job?: number } = {}) => await createTaskOnce(db, input(o.step ?? BUILD_CHECK_STEP, patch, o.job ?? null), o.step === LINT_STEP ? lintPassed : buildPassed);
  const end = async (id: number, state: "done" | "failed", exitCode: number) => await db.run(db.k.updateTable("build_tasks")
    .set({ state, ended_at: new Date().toISOString(), results: JSON.stringify([{ step: "t", exitCode, timedOut: false, oomKilled: false }]) }).where("id", "=", id));
  const jobOf = async (id: number) => (await loadTasks(db, [id])).get(id)!.jobId;

  const [a, b] = await Promise.all([once(PATCH, { job: 1 }), once(PATCH, { job: 1 })]);
  assert.equal(a.id, b.id, "two runs asking at once share one task");
  assert.equal((await once(PATCH, { job: 2 })).id, a.id, "an open task is reused");
  assert.equal(await jobOf(a.id), 2, "the job that waits for a reused open task owns it");
  assert.notEqual((await once(`${PATCH}+c\n`)).id, a.id, "another patch is a new task");

  await end(a.id, "done", 0);
  assert.equal((await once(PATCH)).id, a.id, "a task that passed is read again");

  const failed = await once(`${PATCH}+f\n`);
  await end(failed.id, "failed", 1);
  assert.notEqual((await once(`${PATCH}+f\n`)).id, failed.id, "a failed task runs again");

  // A lint task that finished its steps without its clippy output (an upload that failed) reads as infra, not a pass.
  const unread = await once(PATCH, { step: LINT_STEP });
  await end(unread.id, "done", 0);
  assert.notEqual((await once(PATCH, { step: LINT_STEP })).id, unread.id, "a finished task its read does not pass runs again");

  const other = await once(`${PATCH}+d\n`);
  await cancelTasks(db, { ids: [other.id] }, "test");
  assert.notEqual((await once(`${PATCH}+d\n`)).id, other.id, "a cancelled task is not reused");
  await db.close();
});

test("within one execution of a run, the job's own task is not read twice: a cancelled task and a failed one it read are queued again", async () => {
  const db = await connectDb(":memory:");
  await putRepos(db, { name: "open-app", visibility: "public" });
  const end = async (id: number, state: "done" | "failed", exitCode: number) => await db.run(db.k.updateTable("build_tasks")
    .set({ state, ended_at: new Date().toISOString(), results: JSON.stringify([{ step: "t", exitCode, timedOut: false, oomKilled: false }]) }).where("id", "=", id));
  await new JobScope(3, () => {}).run(async () => {
    const ask = async (patch: string) => await gateTaskOnce(db, input(BUILD_CHECK_STEP, patch, 3), async () => false);
    // A Node lint's base task, cancelled once the changed tree passed; the next gate pass asks for it again.
    const base = await ask(PATCH);
    await cancelTasks(db, { ids: [base] }, "core");
    assert.notEqual(await ask(PATCH), base, "the job's cancelled task is not reused");

    // A build and test that failed (a flaky test) and that the gate read; the session's next push has the same tree.
    const flaky = await ask(`${PATCH}+f\n`);
    await end(flaky, "failed", 1);
    await awaitBuildTask(db, flaky);
    assert.notEqual(await ask(`${PATCH}+f\n`), flaky, "a failure the run read runs again");
  });
  await db.close();
});
