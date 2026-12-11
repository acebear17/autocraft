// The worlds of the item core's cost tests (test/reduce-batch-cost.test.ts, test/sweep-cost.test.ts) and of their budgets
// (test/budgets/reduce-batch.test.ts, test/budgets/sweep-page.test.ts).
import { refreshWriteSettings } from "../budgets/budget.ts";
import type { ItemEvent } from "../../src/item/contract.ts";
import { installFactsDeps } from "../../src/item/facts.ts";
import { sweep } from "../../src/item/sweep.ts";
import { CHECK, T0, T1, world, type World } from "../world-db.ts";
import { saveMainFailures, savePrHeadFailures, type CheckFailures } from "../../src/data/merge/index.ts";

export type Way = "loaders" | "one";

/** Tracked repo "app" with the item core on and open PRs 1..n against the default branch, each with an idle core row. */
export async function setup(n: number, way: Way): Promise<World> {
  const w = await (await world()).repo();
  installFactsDeps({ sensitive: async () => [], readHead: async () => ({ kind: "skip", why: "not read in this test" }), oneQuery: way === "one" });
  await w.db.prepare("INSERT INTO settings (key, value) VALUES ('core_v2', '1')").run();
  for (let i = 1; i <= n; i++) await addPr(w, i, true);
  return w;
}

export async function addPr(w: World, i: number, row: boolean): Promise<void> {
  await w.pr(i, { head: `${i}`.padEnd(40, "a"), author: `dev${i}` });
  await w.db.prepare("UPDATE items SET base_ref = 'main' WHERE repo = 'app' AND number = ?").run(i);
  if (row) await w.db.prepare("INSERT INTO item_state (repo, number, kind, state, updated_at) VALUES ('app', ?, 'pr', 'idle', ?)").run(i, T0);
}

export const range = (from: number, n: number): number[] => Array.from({ length: n }, (_, i) => from + i);
export const item = (number: number) => ({ repo: "app", number });
/** `per` comments on each PR from someone it waits on for nothing. */
export const comments = (nums: number[], per: number, round: string): ItemEvent[] =>
  nums.flatMap((n) => range(1, per).map((j): ItemEvent => ({ item: item(n), at: T1, kind: "comment", author: "someone", commentId: `C-${round}-${n}-${j}` })));

/**
 * Tracked repo "app" with open PRs 1..n against the default branch, CI running at their heads, each approved for merge and
 * working; then swept until a sweep changes nothing: each waits for a workspace for its final review. `before` sets up the world
 * before the sweeps (an environment, the workspaces that hold its slots).
 */
export async function settled(n: number, before?: (db: World["db"]) => Promise<void>, o: { ci?: "pending" | "failure" } = {}): Promise<World> {
  const w = await (await world()).repo();
  installFactsDeps({ sensitive: async () => [], readHead: async () => ({ kind: "skip", why: "not read in this test" }), oneQuery: true });
  await before?.(w.db);
  for (let i = 1; i <= n; i++) {
    const head = `${i}`.padEnd(40, "a");
    await w.pr(i, { head, author: `dev${i}`, ci: o.ci ?? "pending" });
    await w.db.prepare("UPDATE items SET base_ref = 'main' WHERE repo = 'app' AND number = ?").run(i);
    await w.db.prepare(`INSERT INTO item_state (repo, number, kind, state, goal, approved_by, approved_at, approved_via, accepted_head, updated_at)
      VALUES ('app', ?, 'pr', 'working', 'merge', 'op', ?, 'github', ?, ?)`).run(i, T0, head, T0);
  }
  // The first sweeps queue the reviews and write the waits; one whose statements repeat the last one's took no step that writes.
  let prev = -1;
  for (let round = 0; round < 6; round++) {
    await refreshWriteSettings(w.db);
    const { value, stats } = await w.db.meter(() => sweep(w.db, T1));
    if (!value.corrected.length && stats.statements === prev) return w;
    prev = stats.statements;
  }
  throw new Error(`the sweeps of ${n} PRs did not settle`);
}

/**
 * `settled`, with the default branch red at its one head and each PR's CI red at its head on a test the default branch fails too:
 * every item's facts compare its failures with the default branch's (src/mainci/no-new.ts noNewFailures).
 */
export async function settledRed(n: number): Promise<World> {
  const main = "f".repeat(40);
  const failing = (test: string): CheckFailures => ({ steps: [{ step: "test", keys: [`test ${test}`], targets: [], crash: false }], tests: [test], summary: null, bad: null, runId: 1 });
  return await settled(n, async (db) => {
    await db.run(db.k.insertInto("main_ci").values({ repo: "app", head_sha: main, branch: "main", state: "red", failing: JSON.stringify([{ name: CHECK }]), checks: "[]", committed_at: T0, headline: null, first_seen_at: T0, state_changed_at: T0, updated_at: T0 }));
    await saveMainFailures(db, { repo: "app", headSha: main, state: "read", keys: { [CHECK]: failing("app::flaky") }, reason: null, readAt: T0 });
    for (let i = 1; i <= n; i++) await savePrHeadFailures(db, { repo: "app", headSha: `${i}`.padEnd(40, "a"), state: "read", keys: { [CHECK]: failing("app::flaky") }, reason: null, readAt: T0 });
  }, { ci: "failure" });
}
