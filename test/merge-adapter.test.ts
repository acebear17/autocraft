// The merge adapter over the item core's queue (src/merge/adapter.ts) and the train's cut-over: the first pass supersedes every car
// the code before the train built, and a repo in dry run stays frozen. The car's CI side and the default branch are faked; the
// train's own behaviour runs in the simulator (test/sim/train.test.ts).
import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import { runQueue, type MergeEvent } from "../src/merge/adapter.ts";
import { AUTO_RULE } from "../src/item/contract.ts";
import { installFactsDeps } from "../src/item/facts.ts";
import { getBatch, openBatch, updateBatches } from "../src/data/merge/index.ts";
import { saveSettings, REPO_SETTINGS } from "../src/data/control/index.ts";
import { CUTOVER_NOTE } from "../src/merge/train/pass.ts";
import type { Car, CarCi, TrainDeps } from "../src/merge/train/types.ts";
import type { Querier } from "../src/mirror.ts";
import { T0, tmpdir, world, type World } from "./world-db.ts";

let current: World | null = null;
afterEach(() => { current?.close(); installFactsDeps({}); });

/** Tracked repo "app" with open PRs queued by next() at their heads. The item core is on unless `on` is false. */
async function setup(numbers: number[], o: { on?: boolean } = {}) {
  const w = (current = await (await world()).repo());
  installFactsDeps({ sensitive: async () => [] });
  for (const n of numbers) {
    await w.pr(n);
    await w.db.prepare(`INSERT INTO item_state (repo, number, kind, state, goal, approved_by, approved_at, accepted_head, wait_kind, wait_ref, wait_since, merge_head, merge_mode, merge_queued_at, updated_at)
      VALUES ('app', ?, 'pr', 'waiting', 'merge', ?, ?, ?, 'ci', 'queue:app', ?, ?, 'batch', ?, ?)`).run(n, AUTO_RULE, T0, `sha${n}`, T0, `sha${n}`, T0, T0);
  }
  if (o.on ?? true) await w.db.prepare("INSERT INTO settings (key, value) VALUES ('core_v2', '1')").run();
  return w;
}

const JOB = { id: 1, resumes: 0 };

/** A CarCi that records the cars it closed; the default branch head cannot be read, so the pass stops right after the cut-over. */
function fakes(): { deps: TrainDeps; closed: { car: number; reason: string }[] } {
  const closed: { car: number; reason: string }[] = [];
  const ci: CarCi = {
    start: async () => ({ ok: false, error: "not in this test" }),
    read: async () => { throw new Error("not in this test"); },
    failing: async () => [],
    rerunFailed: async () => "used" as const,
    cancel: async () => true,
    close: async (car: Car, reason: string) => { closed.push({ car: car.id, reason }); },
    tipGreen: async () => ({ green: false, why: "not in this test", pending: true }),
  };
  const deps: TrainDeps = {
    exec: async () => ({ code: 1, stdout: "", stderr: "not in this test" }), querier: {} as Querier, now: () => new Date(T0), root: tmpdir("merge-adapter-git"),
    mainHead: async () => null, ci,
  };
  return { deps, closed };
}

/** A car the batch-era queue opened (no burst): open, with its PR, holding PR 1 at its queued head. */
async function oldCar(w: World): Promise<number> {
  const { id } = await openBatch(w.db, { repo: "app", baseSha: "main0", commitSha: "tip0", parentId: null, taskId: null, members: [{ number: 1, head_oid: "sha1" }], at: T0, build: null, runId: "old", prs: [1] });
  await updateBatches(w.db, "app", [{ id, at: T0, set: { state: "open", pr_number: 70, pr_url: "https://github.com/o/app/pull/70" } }]);
  return id;
}

test("with the item core off nothing merges", async () => {
  const w = await setup([1, 2], { on: false });
  const { deps, closed } = fakes();
  const pass = await runQueue(w.db, "app", JOB, { train: deps, log: () => {} });
  assert.deepEqual(pass, { events: [], batches: [] });
  assert.deepEqual(closed, []);
});

test("the first pass supersedes a car from before the train and its PRs go back to the queue; a repo in dry run keeps it", async () => {
  const w = await setup([1]);
  const car = await oldCar(w);
  const { deps, closed } = fakes();
  await saveSettings(w.db, [{ key: REPO_SETTINGS.mergeDryRun.name, repo: "app", value: "on" }], "test");
  await runQueue(w.db, "app", JOB, { train: deps, log: () => {} });
  assert.equal((await getBatch(w.db, car))?.state, "open", "dry run leaves the cars in flight as they are");
  assert.deepEqual(closed, []);

  await saveSettings(w.db, [{ key: REPO_SETTINGS.mergeDryRun.name, repo: "app", value: null }], "test");
  const pass = await runQueue(w.db, "app", JOB, { train: deps, log: () => {} });
  assert.equal((await getBatch(w.db, car))?.state, "superseded");
  assert.deepEqual(closed, [{ car, reason: CUTOVER_NOTE }], "its integration PR is closed with the cut-over note");
  const left = pass.events.filter((e): e is Extract<MergeEvent, { kind: "left-car" }> => e.kind === "left-car");
  assert.deepEqual(left.map((e) => [e.item.number, e.car]), [[1, car]], "its member goes back to the queue");
});
