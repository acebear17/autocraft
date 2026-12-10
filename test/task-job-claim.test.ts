// A task job claims its own task on the login the schedule bound it to, checking only that task: its statements do not grow
// with the queued tasks of other items, and a resumed job whose run goes on reads no queue at all.
import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import { createEnv } from "../src/build/envs.ts";
import { ensureItemRow, writeItemRow } from "../src/data/item/index.ts";
import { insertRun, insertTask, loadTask, moveTask } from "../src/data/task/index.ts";
import { installFactsDeps } from "../src/item/facts.ts";
import type { TaskKind } from "../src/task/contract.ts";
import { KINDS } from "../src/task/kinds/index.ts";
import { taskStep, taskWork } from "../src/runner/core-steps.ts";
import { ParkedError } from "../src/runner/park.ts";
import { reportingTaskRunner } from "./fake-runner.ts";
import { expectFlat } from "./helpers/query-count.ts";
import { T0, world, type World } from "./world-db.ts";

let current: World[] = [];
afterEach(() => { for (const w of current) w.close(); current = []; installFactsDeps({}); });

/** A fix that parks at once, as a run does at its first model call; the job goes on from it when resumed. */
const fix = { ...KINDS.fix, run: async () => { throw new ParkedError({ on: ["test"], until: Date.now() + 60_000 }); } };
const parked = (e: unknown): string => { if (e instanceof ParkedError) return "parked"; throw e; };

/**
 * A maintainer's runner with room; a workspace pool of two slots, one held by a claimed run, so read-only tasks wait for the pool
 * and pushing ones do not; `n` read-only reviews queued ahead, which a routing pass would read facts for and pass over; and one
 * queued fix, which the schedule binds. Returns the fix and the login the schedule bound it to.
 */
async function setup(n: number): Promise<{ w: World; task: number; login: string }> {
  const w = await (await world()).repo();
  current.push(w);
  installFactsDeps({ sensitive: async () => [] });
  await w.db.prepare("INSERT INTO settings (key, value) VALUES ('core_v2', '1')").run();
  await reportingTaskRunner(w.db, "maint", 8, "maintainer");
  await createEnv(w.db, { id: "pods", label: "Pods", kind: "kubernetes", slots: 2, settings: { workspaceSlots: 2 } }, "op");
  const by = { login: "maint", at: T0, via: "github" as const };
  const queue = async (number: number, weight: number, kind: TaskKind, pushes: boolean) => {
    const head = `${number}`.padEnd(40, "a");
    await w.pr(number, { head });
    const item = { repo: "app", number };
    const row = await ensureItemRow(w.db, item, "pr", T0);
    await writeItemRow(w.db, { ...row, state: "working", goal: "merge", started: by, approved: by, acceptedHead: head, weight }, row.version);
    return await insertTask(w.db, { item, kind, scope: null, pushes, instruction: pushes ? "fix it" : null, trigger: {}, requestedBy: null, headAtStart: head }, T0);
  };
  const now = new Date().toISOString();
  const busy = await queue(900, 5, "review", false);
  await moveTask(w.db, busy.id, ["queued"], { state: "running", at: now });
  await insertRun(w.db, { taskId: busy.id, try: 1, runner: { login: "maint", helper: null }, callId: null, workspaceId: null, claimedAt: now });
  const task = await queue(999, 5, "fix", true);
  for (let i = 1; i <= n; i++) await queue(i, 8, "review", false);
  const bound = (await taskWork(w.db, now)).find((t) => t.task.id === task.id);
  assert.ok(bound?.login, "the schedule binds the fix to a runner");
  return { w, task: task.id, login: bound.login };
}

test("a task job claims its task on the schedule's login with statements that do not grow with the queue, and its resume reads no queue", async () => {
  // Past this process's routing caches, as a job runs in its own process.
  const later = (s: number) => new Date(Date.now() + s * 1000).toISOString();
  await expectFlat(async (size) => {
    const { w, task, login } = await setup(size);
    return {
      db: w.db,
      run: async () => {
        assert.equal(await taskStep(w.db, later(11), { kinds: { fix } }, { taskId: task, login, job: { id: 1, resumes: 0 } }).catch(parked), "parked");
        assert.equal((await loadTask(w.db, task))?.state, "running", "claimed");
      },
    };
  }, 3, 12);
  await expectFlat(async (size) => {
    const { w, task, login } = await setup(size);
    assert.equal(await taskStep(w.db, later(11), { kinds: { fix } }, { taskId: task, login, job: { id: 1, resumes: 0 } }).catch(parked), "parked");
    assert.equal((await loadTask(w.db, task))?.state, "running", "claimed before the resume");
    return {
      db: w.db,
      run: async () => {
        // The queue read every routing pass starts with (queuedRouteCands), by its call site.
        const queueReads: string[] = [];
        const stop = w.db.observe((e) => { if (e.kind === "query" && /\bqueuedRouteCands\b/.test(e.site)) queueReads.push(e.site); }, { sites: true });
        try {
          assert.equal(await taskStep(w.db, later(22), { kinds: { fix } }, { taskId: task, job: { id: 1, resumes: 1 } }).catch(parked), "parked");
        } finally {
          stop();
        }
        assert.deepEqual(queueReads, [], "the resume reads no queue");
      },
    };
  }, 3, 12);
});
