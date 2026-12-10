// Jobs are unique per (step, repo): two repos of one step run together within step_parallel, one repo never twice,
// and when the process cap is reached the security class starts first.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import { SCRATCH } from "./scratch.ts";
import { everySeq } from "../src/async-seq.ts";
import { connectDb } from "./helpers/raw-db.ts";

process.env.AUTOCRAFT_EXTRA_STEPS = fileURLToPath(new URL("./runner-steps.ts", import.meta.url));

const { connect } = await import("../src/db.ts");
const { enqueue, getJob } = await import("../src/runner/jobs.ts");
const { Runner } = await import("../src/runner/runner.ts");
const { setStepParallel } = await import("../src/runner/concurrency.ts");

mkdirSync(SCRATCH, { recursive: true });
const dir = mkdtempSync(join(SCRATCH, "step-repo-"));
const db = await connectDb(join(dir, "t.db"));
for (const r of ["a", "b"]) await db.run(db.k.insertInto("tracked_repos").values({ name: r, pipeline: 1 }).onConflict((oc) => oc.doNothing()));
const make = (maxJobs?: number) => new Runner({ db, dbTarget: join(dir, "t.db"), logs: join(dir, "logs"), killAfterMs: 2000, log: () => {}, ...(maxJobs ? { maxJobs } : {}) });
const runners: InstanceType<typeof Runner>[] = [];
after(async () => { for (const r of runners) await r.stop(); await db.close(); rmSync(dir, { recursive: true, force: true }); });

const state = async (id: number) => (await getJob(db, id)).state;
async function pump(r: InstanceType<typeof Runner>, cond: () => Promise<boolean>, ms = 120_000): Promise<void> {
  const end = Date.now() + ms;
  while (!await cond()) {
    if (Date.now() > end) throw new Error("timed out");
    await r.tick();
    await new Promise((x) => setTimeout(x, 50));
  }
}
const settle = async (r: InstanceType<typeof Runner>, ids: number[]) => pump(r, async () => await everySeq(ids, async (i) => ["done", "failed"].includes(await state(i))));

test("step_parallel: two repos run together with none, wait for each other with 1, and one repo never runs twice", async () => {
  const r = make();
  runners.push(r);
  await setStepParallel(db, "none", "test");
  const [a, b, a2] = [await enqueue(db, "test-repo", { repo: "a", ms: 1500 }, "t"), await enqueue(db, "test-repo", { repo: "b", ms: 1500 }, "t"), await enqueue(db, "test-repo", { repo: "a", ms: 100 }, "t")];
  await pump(r, async () => await state(a.id) === "running" && await state(b.id) === "running");
  assert.equal(await state(a2.id), "queued", "the second job of repo a waits for the first");
  await settle(r, [a.id, b.id, a2.id]);

  await setStepParallel(db, 1, "test");
  const [c, d] = [await enqueue(db, "test-repo", { repo: "a", ms: 1000 }, "t"), await enqueue(db, "test-repo", { repo: "b", ms: 100 }, "t")];
  await pump(r, async () => await state(c.id) === "running");
  await r.tick();
  assert.equal(await state(d.id), "queued", "with step_parallel 1 the second repo waits");
  await settle(r, [c.id, d.id]);
  // "none" is the default, so only the change to 1 is a change, audited.
  assert.equal((await db.get(db.k.selectFrom("audit").select((eb) => eb.fn.countAll<number>().as("n")).where("action", "=", "step-parallel")))!.n, 1);
});

test("at the process cap a queued security-class job starts before an older normal job", async () => {
  const r = make(1);
  runners.push(r);
  await setStepParallel(db, "none", "test");
  const busy = await enqueue(db, "test-sleep", { ms: 1200 }, "t");
  await pump(r, async () => await state(busy.id) === "running");
  const normal = await enqueue(db, "test-repo", { repo: "a", ms: 50 }, "t");
  const urgent = await enqueue(db, "test-urgent", { repo: "b", ms: 50 }, "t");
  await settle(r, [busy.id, normal.id, urgent.id]);
  assert.ok((await getJob(db, urgent.id)).startedAt! <= (await getJob(db, normal.id)).startedAt!, "the security job started first");
});
