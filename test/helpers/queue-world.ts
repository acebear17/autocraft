// A repo whose PRs wait in the merge queue, and the real merge pass over them: the fixtures of test/effects-job.test.ts and of
// the merge-pass budget (test/budgets/merge-pass.test.ts).
import { createEnv } from "../../src/build/envs.ts";
import { AUTO_RULE } from "../../src/item/contract.ts";
import { installFactsDeps } from "../../src/item/facts.ts";
import { runQueue, type ApplyMergeEvent, type MergeAdapter } from "../../src/merge/adapter.ts";
import type { CarCi, TrainDeps } from "../../src/merge/train/types.ts";
import type { Querier } from "../../src/mirror.ts";
import { T0, tmpdir, world, type World } from "../world-db.ts";

/** Tracked repo "app" with its merge check on and PRs 1..n approved for merge and queued, the item core on. */
export async function setup(n: number): Promise<World> {
  const w = await (await world()).repo();
  installFactsDeps({ sensitive: async () => [] });
  await w.db.prepare("INSERT INTO settings (key, value) VALUES ('core_v2', '1'), ('merge_check:app', 'on')").run();
  for (let i = 1; i <= n; i++) {
    const head = `${i}`.padEnd(40, "a");
    await w.pr(i, { head });
    await w.db.prepare("UPDATE items SET base_ref = 'main' WHERE repo = 'app' AND number = ?").run(i);
    await w.db.prepare(`INSERT INTO item_state (repo, number, kind, state, goal, approved_by, approved_at, accepted_head, wait_kind, wait_ref, wait_since, wait_detail, merge_head, merge_mode, merge_queued_at, updated_at)
      VALUES ('app', ?, 'pr', 'waiting', 'merge', ?, ?, ?, 'ci', 'queue:app', ?, ?, ?, 'direct', ?, ?)`).run(i, AUTO_RULE, T0, head, T0, JSON.stringify({ head, running: 0, total: 1 }), head, T0, T0);
  }
  return w;
}

/**
 * Repo "app" with PRs 1..n queued as setup() has them, approved by a maintainer, whose final review covers each head, in a repo
 * with a workspace environment: next() keeps each in the queue after the train tells it its place, so a later pass sees it again.
 */
export async function queuedSetup(n: number): Promise<World> {
  const w = await setup(n);
  await w.db.prepare("UPDATE item_state SET approved_by = 'maint' WHERE repo = 'app'").run();
  for (let i = 1; i <= n; i++) {
    await w.db.prepare(`INSERT INTO tasks (repo, number, kind, scope, pushes, trigger, head_at_start, state, outcome, created_at, ended_at)
      VALUES ('app', ?, 'review', 'final', 0, '{}', ?, 'done', 'replied', ?, ?)`).run(i, `${i}`.padEnd(40, "a"), T0, T0);
  }
  await createEnv(w.db, { id: "pods", label: "Pods", kind: "kubernetes", slots: 2, settings: { image: "autocraft:test" } }, "op");
  return w;
}

/**
 * The train's outside world for the real merge pass (runQueue and the train, src/merge/adapter.ts): the default branch head reads,
 * nothing else does, so no car is built, the close rule waits (the clock is at the PRs' approval) and every queued PR is told its
 * place, as a `car-place` event.
 */
export function trainDeps(): TrainDeps {
  const ci: CarCi = {
    start: async () => ({ ok: false, error: "not in this test" }),
    read: async () => { throw new Error("not in this test"); },
    failing: async () => [],
    rerunFailed: async () => "used" as const,
    cancel: async () => true,
    close: async () => {},
    tipGreen: async () => ({ green: false, why: "not in this test", pending: true }),
  };
  return {
    exec: async () => ({ code: 1, stdout: "", stderr: "not in this test" }), querier: {} as Querier, now: () => new Date(T0), root: tmpdir("effects-job-git"),
    mainHead: async () => "m".repeat(40), ci,
  };
}

/** The real merge pass as mergeStep's merge dep; `told` counts the `car-place` events it applies, by PR number. */
export function trainMerge(): MergeAdapter & { told: Map<number, number> } {
  const train = trainDeps();
  const told = new Map<number, number>();
  const counted = (apply: ApplyMergeEvent): ApplyMergeEvent => async (e) => {
    if (e.kind === "car-place") told.set(e.item.number, (told.get(e.item.number) ?? 0) + 1);
    await apply(e);
  };
  return { told, run: (db, repo, job, apply, o) => runQueue(db, repo, job, { train, log: () => {}, ...(apply ? { apply: counted(apply) } : {}), ...(o?.flush ? { flush: o.flush } : {}), ...(o?.timeUp ? { timeUp: o.timeUp } : {}), ...(o?.held ? { held: true } : {}) }) };
}
