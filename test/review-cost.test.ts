// scripts/review-cost.mjs reads a full review's cost from the instance's database. Tasks keep a repository's short name, so an
// owner/name repository given to it still finds them; a named pull request without an ended full review gets its tasks listed,
// so a round whose reviews did not match shows why.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { test } from "node:test";
import { promisify } from "node:util";
import { endRun, insertRun, insertTask, moveTask } from "../src/data/task/index.ts";
import { savePassRecord } from "../src/data/task/sessions.ts";
import { dbEnv } from "../src/db/open.ts";
import { sqliteOnly, testDatabase } from "./test-db.ts";

const run = promisify(execFile);
const HEAD = "1".repeat(40);
const AT = "2026-12-06T10:00:00.000Z", END = "2026-12-06T11:00:00.000Z";

async function seeded() {
  const t = await testDatabase();
  const db = await t.open({ app: true });
  const task = (number: number, scope: "full" | "delta") =>
    insertTask(db, { item: { repo: "designcraft", number }, kind: "review", scope, pushes: false, instruction: null, trigger: {}, requestedBy: null, headAtStart: HEAD }, AT);
  const passes = { variant: "auto", plan: { tier: "normal" }, totals: [{ step: "integrator", model: "opus", calls: 1, ms: 1000, cost: 2.5 }, { step: "specialist", model: "haiku", calls: 6, ms: 6000, cost: 0.75 }], floored: 4, checked: 7 };
  const done = await task(11, "full");
  await db.prepare("UPDATE tasks SET state = 'done', outcome = 'replied', ended_at = ?, result = ? WHERE id = ?").run(END, JSON.stringify({ summary: "s", passes }), done.id);
  const running = await task(12, "full");
  await db.prepare("UPDATE tasks SET state = 'running' WHERE id = ?").run(running.id);
  const delta = await task(12, "delta");
  await db.prepare("UPDATE tasks SET state = 'done', outcome = 'replied', ended_at = ? WHERE id = ?").run(END, delta.id);
  await db.close();
  return { t, ids: { done: done.id, running: running.id, delta: delta.id } };
}

const script = (target: string, ...args: string[]) =>
  run(process.execPath, ["--no-warnings", "scripts/review-cost.mjs", ...args], { env: dbEnv(target), cwd: process.cwd() });

test("review-cost finds reviews by owner/name and lists the tasks of a pull request without an ended full review", { skip: sqliteOnly("the script reads the test's SQLite file") }, async () => {
  const { t, ids } = await seeded();
  try {
    const { stdout } = await script(t.target, "storytold/designcraft", "11", "12", "--json");
    const out = JSON.parse(stdout) as { reviews: { task: number; variant: string; costTotal: number; floored: number; checked: number }[]; unmatched: { number: number; tasks: { id: number; kind: string; scope: string; state: string }[] }[] };
    assert.deepEqual(out.reviews.map((r) => r.task), [ids.done], "the owner is dropped: the ended full review is found");
    assert.equal(out.reviews[0]!.variant, "auto");
    assert.ok(out.reviews[0]!.costTotal > 0, "its cost comes from the record's totals");
    assert.ok(out.reviews[0]!.floored > 0 && out.reviews[0]!.checked > 0, "the record's floored and checked counts are read");
    assert.deepEqual(out.unmatched.map((u) => u.number), [12], "only the pull request without an ended full review is unmatched");
    const tasks = out.unmatched[0]!.tasks;
    assert.ok(tasks.some((x) => x.id === ids.running && x.kind === "review" && x.scope === "full" && x.state === "running"), "the running full review is listed with its state");
    assert.ok(tasks.some((x) => x.id === ids.delta && x.scope === "delta" && x.state === "done"), "the ended delta review is listed with its scope");

    const text = (await script(t.target, "storytold/designcraft", "12")).stdout;
    assert.match(text, /no ended full reviews match/);
    assert.ok(text.includes("designcraft#12") && text.includes("running") && text.includes("delta"), `the text names the pull request and its tasks:\n${text}`);
  } finally {
    await t.close();
  }
});

test("review-cost reads the cost of a review that ended after an infra end from its last run's kept record", { skip: sqliteOnly("the script reads the test's SQLite file") }, async () => {
  const t = await testDatabase();
  try {
    const db = await t.open({ app: true });
    const task = await insertTask(db, { item: { repo: "designcraft", number: 13 }, kind: "review", scope: "full", pushes: false, instruction: null, trigger: {}, requestedBy: null, headAtStart: HEAD }, AT);
    assert.ok(await moveTask(db, task.id, ["queued"], { state: "running", at: AT }));
    const saved = { run: { name: "auto", plan: { tier: "normal" } }, merged: { calls: [{ step: "specialist", model: "haiku", ms: 6000, cost: 0.75 }], floored: 4, listed: [{}, {}] } };
    for (const n of [1, 2]) {
      const r = await insertRun(db, { taskId: task.id, try: 1, runner: { login: "runner", helper: null }, callId: null, workspaceId: null, claimedAt: AT });
      await savePassRecord(db, r.id, { plan: saved, calls: {} });
      assert.ok(await endRun(db, r.id, { end: "infra", layer: "runner", error: `the runner went away ${n}` }, { at: END }));
    }
    // The retry rule's `cannot` ends the task after its infra ends (src/item/reduce.ts retry).
    assert.ok(await moveTask(db, task.id, ["running"], { state: "done", at: END, outcome: "failed", result: { summary: "cannot" } }));
    await db.close();
    const out = JSON.parse((await script(t.target, "designcraft", "13", "--json")).stdout) as { reviews: { task: number; variant: string | null; costTotal: number | null; floored: number | null }[] };
    assert.deepEqual(out.reviews.map((r) => r.task), [task.id]);
    assert.equal(out.reviews[0]!.variant, "auto", "the variant comes from the kept record's plan");
    assert.ok((out.reviews[0]!.costTotal ?? 0) > 0, "the cost comes from the kept record's calls");
    assert.ok((out.reviews[0]!.floored ?? 0) > 0, "the floored count comes from the kept record");
  } finally {
    await t.close();
  }
});
