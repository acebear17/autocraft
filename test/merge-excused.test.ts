// A PR red only with the default branch's failures merges while the branch is red (no new failures, design 4.3), directly and in a
// batch; a merge refused for its CI is planned again when the default branch's CI moves; and a pull_request run that names its base
// is compared with that base only. GitHub and git are faked (test/world-db.ts).
import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import { installFactsDeps } from "../src/item/facts.ts";
import { next } from "../src/item/next.ts";
import { reduce } from "../src/item/reduce.ts";
import { noNewFailures } from "../src/mainci/no-new.ts";
import { saveMainFailures, type CheckFailures } from "../src/data/merge/index.ts";
import { AUTO_RULE } from "../src/item/contract.ts";
import { CHECK, T0, T1, world, type World } from "./world-db.ts";

let current: World | null = null;
afterEach(() => { current?.close(); current = null; installFactsDeps({}); });

const MAIN = "m".repeat(40);
const keys = (test: string) => JSON.stringify({ [CHECK]: { steps: [{ step: "test", keys: [`test ${test}`], targets: [], crash: false }], tests: [test], summary: null, bad: null, runId: null } });

/**
 * Repo "app" with PR `n` queued by next() (direct when `fresh`, else for a batch), the default branch red at MAIN failing parser::empty
 * unless `red` is false. A PR head's read is kept in process, so each test has its own PR.
 */
async function setup(n: number, fresh: boolean, red = true): Promise<World> {
  const w = (current = await (await world()).repo());
  installFactsDeps({ sensitive: async () => [] });
  await w.pr(n);
  await w.db.prepare("UPDATE items SET base_ref = 'main' WHERE repo = 'app' AND number = ?").run(n);
  await w.db.prepare(`INSERT INTO item_state (repo, number, kind, state, goal, approved_by, approved_at, accepted_head, wait_kind, wait_ref, wait_since, merge_head, merge_mode, merge_queued_at, updated_at)
    VALUES ('app', ?, 'pr', 'waiting', 'merge', ?, ?, ?, 'ci', 'queue:app', ?, ?, ?, ?, ?)`).run(n, AUTO_RULE, T0, `sha${n}`, T0, `sha${n}`, fresh ? "direct" : "batch", T0, T0);
  await w.db.prepare(`INSERT INTO tasks (repo, number, kind, scope, pushes, trigger, head_at_start, state, outcome, created_at, ended_at)
    VALUES ('app', ?, 'review', 'final', 0, '{}', ?, 'done', 'replied', ?, ?)`).run(n, `sha${n}`, T0, T0);
  await w.db.prepare("INSERT INTO settings (key, value) VALUES ('core_v2', '1')").run();
  if (red) await redMain(w, MAIN);
  return w;
}

async function redMain(w: World, sha: string): Promise<void> {
  await w.db.prepare(`INSERT INTO main_ci (repo, head_sha, branch, state, failing, checks, first_seen_at, state_changed_at, updated_at) VALUES ('app', ?, 'main', 'red', ?, ?, ?, ?, ?)`)
    .run(sha, JSON.stringify([{ name: CHECK }]), JSON.stringify([{ name: CHECK, state: "failure" }]), T0, T0, T0);
  await w.db.prepare("INSERT INTO main_ci_failures (repo, head_sha, state, keys, reason, read_at) VALUES ('app', ?, 'read', ?, NULL, ?)").run(sha, keys("parser::empty"), T1);
}

/** The PR head's failed log as read: it names `test`. */
const prLog = (w: World, sha: string, test: string) => w.db.prepare("INSERT INTO pr_head_failures (repo, head_sha, state, keys, reason, read_at) VALUES ('app', ?, 'read', ?, NULL, ?)").run(sha, keys(test), T1);

test("a pull_request run that names its base is compared with that base, not with every head it may have merged", async () => {
  const w = (current = await (await world()).repo());
  const green = "b".repeat(40), red = "d".repeat(40);
  const t = (m: number) => new Date(Date.parse("2026-11-30T04:00:00.000Z") + m * 60_000).toISOString();
  // Green b seen at 0; red d committed at 1 but first seen at 3, after the PR's run was made at 2.
  await w.db.prepare(`INSERT INTO main_ci (repo, head_sha, branch, state, failing, checks, committed_at, first_seen_at, state_changed_at, updated_at) VALUES ('app', ?, 'main', 'green', '[]', '[]', ?, ?, ?, ?)`).run(green, t(0), t(0), t(0), t(0));
  await w.db.prepare(`INSERT INTO main_ci (repo, head_sha, branch, state, failing, checks, committed_at, first_seen_at, state_changed_at, updated_at) VALUES ('app', ?, 'main', 'red', ?, '[]', ?, ?, ?, ?)`)
    .run(red, JSON.stringify([{ name: CHECK }]), t(1), t(3), t(3), t(3));
  const mainCheck: CheckFailures = { steps: [{ step: "test", keys: ["test greeting"], targets: [], crash: false }], tests: ["greeting"], summary: null, bad: null, runId: 1 };
  await saveMainFailures(w.db, { repo: "app", headSha: red, state: "read", keys: { [CHECK]: mainCheck }, reason: null, readAt: t(3) });
  const read = (head: string, base?: string) => async () => ({ kind: "failure" as const, failure: { head, checks: [{ name: CHECK, conclusion: "failure", runId: 9, run: { attempt: 1, createdAt: t(2), ...(base ? { base } : {}) }, steps: [{ job: "j", step: "test", tail: "---- greeting stdout ----\nthread 'greeting' panicked at src/lib.rs:3:5:\nboom\n\nfailures:\n    greeting\n" }] }] } });
  const byCheck = [{ id: `check:${CHECK}`, check: CHECK }];
  const now = Date.parse(t(10));
  assert.equal(await noNewFailures(w.db, "app", { head: "p1", base: null }, byCheck, null, now, read("p1", red)), true, "its base is red with the same failure");
  assert.equal(await noNewFailures(w.db, "app", { head: "p2", base: null }, byCheck, null, now, read("p2", green)), false, "its base was green: the failure is the PR's");
  assert.equal(await noNewFailures(w.db, "app", { head: "p3", base: null }, byCheck, null, now, read("p3")), false, "no base named: every head the run may have merged must fail it");
});
