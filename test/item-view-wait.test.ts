// The wait line on a database: a waiting task reads its place in the queue of the resource it waits for (Task Runner routing, the
// build claim, the workspace pool's claims, GitHub's write budget) only when views() is asked for it, and the place follows the
// dispatcher's order, not the order the items were asked in.
import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import { views } from "../src/item/view.ts";
import type { ItemKey, View } from "../src/item/contract.ts";
import { T0, world, type World } from "./world-db.ts";

let current: World | null = null;
afterEach(() => current?.close());

const at = (minute: number) => new Date(Date.parse(T0) + minute * 60_000).toISOString();
/** The place the line names (wait-line.ts placeText). */
const placeOf = (v: View | undefined): number => {
  const text = v?.wait?.text ?? "", m = /#(\d+) of/.exec(text);
  return m ? Number(m[1]) : /next of|the only one/.test(text) ? 1 : NaN;
};

async function seed(w: World): Promise<void> {
  const run = (sql: string, ...args: (string | number | null)[]) => w.db.prepare(sql).run(...args);
  const waiting = "INSERT INTO item_state (repo, number, kind, state, started_by, started_at, started_via, weight, wait_kind, wait_ref, wait_since, wait_detail, updated_at) VALUES ('app', ?, 'pr', 'waiting', 'op', ?, 'github', ?, ?, ?, ?, ?, ?)";
  // Task Runner routing: two people's reviews, the lighter item's task the older one.
  await run(waiting, 1, at(0), 3, "runner", "repo:app", at(1), JSON.stringify({ task: "review" }), at(1));
  await run(waiting, 2, at(0), 8, "runner", "repo:app", at(2), JSON.stringify({ task: "review" }), at(2));
  const task = "INSERT INTO tasks (repo, number, kind, scope, requested_by, requested_via, state, created_at) VALUES ('app', ?, 'review', 'full', 'op', 'github', 'queued', ?)";
  await run(task, 1, at(1));
  await run(task, 2, at(2));
  // The build claim: the older task of a lower priority claims after both of priority 0. The oldest task of all, a PR build of an
  // untracked repo, is one no environment takes, so it is not counted.
  const ci = (head: string) => JSON.stringify({ head, running: 0, total: 0, build: true });
  await run(waiting, 3, at(0), 5, "ci", "head:c3", at(3), ci("c3"), at(3));
  await run(waiting, 4, at(0), 5, "ci", "head:c4", at(3), ci("c4"), at(3));
  await run(waiting, 5, at(0), 5, "ci", "head:c5", at(3), ci("c5"), at(3));
  const build = "INSERT INTO build_tasks (step, repo, number, head_sha, base_sha, requires, priority, plan, state, queued_at) VALUES ('pr-build', ?, ?, ?, 'b', '{}', ?, '[]', 'queued', ?)";
  await run(build, "lib", 1, "l1", 0, at(2));
  await run(build, "app", 5, "c5", -5, at(3));
  await run(build, "app", 4, "c4", 0, at(4));
  await run(build, "app", 3, "c3", 0, at(5));
  const caps = JSON.stringify({ os: "linux", arch: "x86_64", cpus: 8, memGb: 32, diskGb: 100, display: false, gpu: false, toolchains: [] });
  await run("INSERT INTO build_envs (id, label, kind, enabled, slots, key_hash, capabilities, last_seen_at, created_at) VALUES ('pods', 'Pods', 'remote', 1, 2, 'k', ?, ?, ?)", caps, new Date().toISOString(), at(0));
  await run("INSERT INTO main.settings (key, value) VALUES ('build_feature:pr-builds:app', 'on')");
  // The workspace pool's claims: a freed slot re-checks them in repo and number order, so the line counts them.
  await run(waiting, 6, at(0), 5, "pod", "workspace:app", at(9), JSON.stringify({ pool: "workspace" }), at(9));
  await run(waiting, 7, at(0), 5, "pod", "workspace:app", at(6), JSON.stringify({ pool: "workspace" }), at(6));
  // GitHub's write budget: the writes it holds in retry order.
  const budget = "budget:app on o";
  await run(waiting, 8, at(0), 5, "github", budget, at(7), JSON.stringify({ what: "budget" }), at(7));
  const effect = "INSERT INTO effects (repo, number, kind, payload, state, next_at, created_at, result) VALUES ('app', ?, 'comment', '{}', 'pending', ?, ?, ?)";
  await run(effect, 9, at(20), at(1), JSON.stringify({ paced: { ref: budget, reason: "budget" } }));
  await run(effect, 8, at(30), at(2), JSON.stringify({ paced: { ref: budget, reason: "budget" } }));
  // An author's wait has no queue.
  await run(waiting, 10, at(0), 5, "author", "login:lee", at(8), JSON.stringify({ what: "push" }), at(8));
}

const KEYS: ItemKey[] = [1, 2, 3, 4, 5, 6, 7, 8, 10].map((number) => ({ repo: "app", number }));

test("each waiting task reads its place in its resource's queue, in the dispatcher's order", async () => {
  const w = (current = await (await world()).repo());
  for (const n of [1, 2, 3, 4, 5, 6, 7, 8, 9, 10]) await w.pr(n);
  await seed(w);
  const got = await views(w.db, KEYS, { waits: true });
  const v = (n: number) => got.get(`app#${n}`);
  for (const n of [1, 2, 3, 4, 5, 6, 7, 8]) assert.ok(v(n)?.wait?.text, `app#${n} shows a wait line`);
  assert.deepEqual([1, 2, 3, 4, 5, 6, 7, 8].map((n) => v(n)!.wait!.resource), ["runner", "runner", "build", "build", "build", "workspace", "workspace", "github"]);
  assert.ok(placeOf(v(2)) < placeOf(v(1)), "the heavier item's task is routed first though it is newer");
  assert.ok(placeOf(v(4)) < placeOf(v(3)) && placeOf(v(3)) < placeOf(v(5)), "builds claim by priority, then the oldest task");
  assert.match(v(4)!.wait!.text, /next of 3/, "a task no environment takes is not counted");
  for (const n of [6, 7]) assert.match(v(n)!.wait!.text, /2 waiting for a slot/, "claims for a workspace slot are counted, not placed in a queue");
  assert.ok(placeOf(v(8)) > 1, "the write tried again first is ahead");
  assert.equal(v(10)?.wait, null, "an author's wait has no queue");
  for (const n of [1, 3, 6, 8]) {
    assert.ok(v(n)!.wait!.order.length > 0);
    assert.ok(!v(n)!.line.includes(v(n)!.wait!.text), "the wait line is not part of the state sentence");
  }

  const plain = await views(w.db, KEYS);
  assert.ok([...plain.values()].every((x) => x.wait === null), "views read no wait line unless asked");
  for (const [id, x] of plain) assert.equal(x.line, got.get(id)!.line);
});
