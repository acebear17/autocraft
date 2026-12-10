import assert from "node:assert/strict";
import { test } from "node:test";
import { finishRun, getRun, insertRun, pruneRuns, rates, RUN_KEEP_MS, runTools } from "../src/agents/runs.ts";
import { saveTools } from "../src/agents/tools.ts";
import { loadCallSpend } from "../src/data/inference/index.ts";
import { connectDb, type Db } from "./helpers/raw-db.ts";

const start = async (db: Db) => await insertRun(db, { jobId: null, step: "fixup", stage: 1, promptId: "p", promptVersion: "1", provider: "claude", model: "m", items: [{ repo: "app", number: 1 }], prompt: "the prompt" });
const use = (id: string, name: string, input: unknown) => ({ type: "assistant", message: { content: [{ type: "tool_use", id, name, input }] } });
const result = (id: string, content: unknown, is_error = false) => ({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: id, content, is_error }] } });

test("tool uses of a call are stored with result sizes and capped arguments", async () => {
  const db = await connectDb(":memory:");
  const run = await start(db);
  await saveTools(db, run, [
    use("a", "Read", { file_path: "/repo/x.rs" }), result("a", "héllo"),
    use("b", "Edit", { file_path: "/repo/x.rs" }), result("b", [{ type: "text", text: "refused" }], true),
    use("c", "Write", { content: "x".repeat(10_000) }), result("c", "0 findings"),
  ]);
  const tools = await runTools(db, run);
  assert.deepEqual(tools.map((t) => [t.seq, t.tool, t.resultBytes, t.isError]), [[1, "Read", 6, false], [2, "Edit", 7, true], [3, "Write", 10, false]]);
  assert.ok(tools[2]!.args!.length <= 4000);
});

test("texts past 14 days are kept compressed and read back; old plain rows still read", async () => {
  const db = await connectDb(":memory:");
  const run = await start(db);
  await finishRun(db, run, { state: "done", output: "the output", costUsd: 0.25 });
  const old = await start(db);
  // Plain rows exist only in SQLite files from before compression (the copy to Postgres compresses them; bytea there).
  const plain = db.dialect === "sqlite";
  if (plain) await db.run(db.k.updateTable("agent_run_texts").set({ prompt: "plain prompt" }).where("run_id", "=", old));
  const ago = (days: number) => new Date(Date.now() - days * 86_400_000).toISOString();
  await db.run(db.k.updateTable("agent_runs").set({ started_at: ago(20) }));
  await pruneRuns(db);
  const d = await getRun(db, run);
  assert.equal(d.prompt, "the prompt");
  assert.equal(d.output, "the output");
  assert.equal(d.costUsd, 0.25);
  assert.equal((await getRun(db, old)).prompt, plain ? "plain prompt" : "the prompt");
  await db.run(db.k.updateTable("agent_runs").set({ started_at: ago(RUN_KEEP_MS / 86_400_000 + 1) }));
  await pruneRuns(db);
  assert.equal((await db.get(db.k.selectFrom("agent_run_texts").select((eb) => eb.fn.countAll<number>().as("n"))))!.n, 0);
});

test("viewers without text access get tools without arguments", async () => {
  const db = await connectDb(":memory:");
  const run = await start(db);
  await saveTools(db, run, [use("a", "Read", { file_path: "/repo/secret.rs" }), result("a", "x")]);
  const t = (await getRun(db, run, { texts: false })).tools;
  assert.deepEqual([t[0]!.tool, t[0]!.args, t[0]!.resultBytes], ["Read", null, 1]);
  assert.match((await getRun(db, run)).tools[0]!.args!, /secret/);
});

test("rates count runs in the UTC hour or day their ISO start time falls in", async () => {
  const db = await connectDb(":memory:");
  const times = ["2026-11-21T14:05:30.123Z", "2026-11-21T00:00:00.000Z", "2026-11-20T23:59:59.999Z", "2026-11-18T07:00:00Z"];
  for (const t of times) await db.run(db.k.updateTable("agent_runs").set({ started_at: t }).where("id", "=", await start(db)));
  const now = Date.parse("2026-11-21T15:30:00Z");
  const counts = async (window: "24h" | "7d") => Object.fromEntries((await rates(db, window, now)).stages.find((s) => s.step === "fixup")!.buckets.filter((b) => b.runs).map((b) => [b.t, b.runs]));
  const hours = { "2026-11-20T23:00:00.000Z": 1, "2026-11-21T00:00:00.000Z": 1, "2026-11-21T14:00:00.000Z": 1 };
  const days = { "2026-11-18T00:00:00.000Z": 1, "2026-11-20T00:00:00.000Z": 1, "2026-11-21T00:00:00.000Z": 2 };
  assert.deepEqual(await counts("24h"), hours);
  assert.deepEqual(await counts("7d"), days);
  if (db.dialect === "sqlite") {
    // The buckets SQLite's strftime gives for the same times.
    const strftime = async (fmt: string, t: string) => (await db.prepare("SELECT strftime(?, ?) AS t").get(fmt, t) as { t: string }).t;
    for (const t of times.slice(0, 3)) assert.ok(await strftime("%Y-%m-%dT%H:00:00.000Z", t) in hours, t);
    for (const t of times) assert.ok(await strftime("%Y-%m-%dT00:00:00.000Z", t) in days, t);
  }
});

test("spend counts the runs ended since the period start, per day and reported model and per day and step, leaves out hidden repos and counts runs without a cost", async () => {
  const db = await connectDb(":memory:");
  const ended = async (repo: string, set: { ended_at: string; cost_usd: number | null; reported_model?: string }, step = "review") => {
    const id = await insertRun(db, { jobId: null, step, stage: 1, promptId: "p", promptVersion: "1", provider: "claude", model: "m", items: [{ repo, number: 1 }], prompt: "x" });
    await db.run(db.k.updateTable("agent_runs").set({ state: "done", input_tokens: 10, ...set }).where("id", "=", id));
  };
  await ended("app", { ended_at: "2026-11-20T10:00:00.000Z", cost_usd: 1.5, reported_model: "m-1" });
  await ended("app", { ended_at: "2026-11-20T23:00:00.000Z", cost_usd: null });
  await ended("secret", { ended_at: "2026-11-20T11:00:00.000Z", cost_usd: 9 });
  await ended("app", { ended_at: "2026-11-18T10:00:00.000Z", cost_usd: 4 });
  await ended("app", { ended_at: "2026-11-20T12:00:00.000Z", cost_usd: 0.5, reported_model: "m-1" }, "fixup");
  await ended("secret", { ended_at: "2026-11-20T13:00:00.000Z", cost_usd: 7 }, "fixup");
  const s = await loadCallSpend(db, { from: "2026-11-19T00:00:00.000Z", vis: { hidden: ["secret"], staff: true } });
  const byModel = Object.fromEntries(s.dayModel.map((r) => [`${r.day} ${r.model}`, [r.calls, r.usd, r.unpriced]]));
  assert.deepEqual(byModel, { "2026-11-20 m-1": [2, 2, 0], "2026-11-20 m": [1, 0, 1] });
  assert.deepEqual(s.repos.map((r) => [r.repo, r.calls]), [["app", 3]]);
  // Per day and step, the hidden repo's runs and the run before the period are left out as they are per step.
  const byDayStep = Object.fromEntries(s.daySteps.map((r) => [`${r.day} ${r.step}`, [r.calls, r.usd, r.unpriced]]));
  assert.deepEqual(byDayStep, { "2026-11-20 review": [2, 1.5, 1], "2026-11-20 fixup": [1, 0.5, 0] });
  assert.deepEqual(Object.fromEntries(s.steps.map((r) => [r.step, [r.input, r.calls, r.usd]])), { review: [20, 2, 1.5], fixup: [10, 1, 0.5] });
});
