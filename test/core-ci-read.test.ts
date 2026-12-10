// The core's CI read (src/item/ci-poll.ts) from the merge job: a PR with a goal whose checks were never stored is read
// from GitHub, and its item leaves the CI wait; a merge pass that throws on one repo ends neither the job nor the CI read,
// and health lists it. A read-only ask on an item with a goal is scheduled whatever the item waits on. A read cut short at
// time-up leaves the repos it did not reach due, with their faults, and the next read starts with them.
import assert from "node:assert/strict";
import { test } from "node:test";
import { T0, world } from "./world-db.ts";
import type { Db } from "../src/db/index.ts";
import { Transient, type Querier } from "../src/mirror.ts";
import { mergeStep, taskWork } from "../src/runner/core-steps.ts";
import { loadPassFaults, recordPassFault } from "../src/runner/core-pass-faults.ts";
import { loadItemRow } from "../src/data/item/index.ts";
import { insertTask } from "../src/data/task/index.ts";
import { enqueue } from "../src/effects/outbox.ts";
import { saveUserSettings } from "../src/data/runners/user-settings.ts";
import { queryDb } from "../src/db/query-db.ts";
import { CORE_TIMERS } from "../src/stages/registry.ts";
import { CI_READ_MS } from "../src/runner/core-schedule.ts";
import { CI_READ_PER_REPO, ciReadDue, ciReadIsDue, readCi, readPlan } from "../src/item/ci-poll.ts";
import { CHECKS_PER_QUERY } from "../src/github/pr-checks.ts";
import { putRepos } from "./helpers/repos.ts";
import { createEnv } from "../src/build/envs.ts";

const HEAD = "sha1";

/** GitHub answering a checks query for PR #1 of the query's first repo at HEAD with two green check runs. */
function greenQuerier(): Querier & { asked: number } {
  const run = (name: string) => ({ __typename: "CheckRun", name, status: "COMPLETED", conclusion: "SUCCESS", checkSuite: null });
  const q = {
    spent: 0, remaining: 5000, asked: 0,
    async query(text: string) {
      q.asked++;
      assert.match(text, /a0: repository\([^)]*\) \{\s*pr1: pullRequest\(number: 1\)/);
      return {
        rateLimit: { cost: 1, remaining: 5000, resetAt: new Date(Date.now() + 3_600_000).toISOString() },
        a0: { pr1: {
          number: 1, state: "OPEN", isDraft: false, headRefOid: HEAD, mergeable: "MERGEABLE", mergeStateStatus: "CLEAN", maintainerCanModify: true, isCrossRepository: false,
          commits: { nodes: [{ commit: { oid: HEAD, checkSuites: { nodes: [] }, statusCheckRollup: { contexts: { nodes: [run("build"), run("test")] } } } }] },
        } },
      };
    },
  };
  return q as never;
}

test("a goal PR with no stored checks is read from GitHub by the merge job and leaves its CI wait", async () => {
  const w = await (await world()).repo();
  const db = w.db as unknown as Db;
  const q = queryDb(db);
  const now = new Date().toISOString();
  await w.pr(1);
  await w.db.prepare("UPDATE items SET base_ref = 'main', ci_state = 'SUCCESS' WHERE repo = 'app' AND number = 1").run();
  // The checks were never read: nothing outside the merge queue reads them.
  await w.db.prepare("DELETE FROM pr_checks WHERE repo = 'app' AND number = 1").run();
  await w.db.prepare(`INSERT INTO item_state (repo, number, kind, state, goal, approved_by, approved_at, approved_via, started_by, started_at, started_via, accepted_head, seen_head, wait_kind, wait_ref, wait_since, wait_detail, updated_at)
    VALUES ('app', 1, 'pr', 'waiting', 'merge', 'maint', ?, 'github', 'maint', ?, 'github', ?, ?, 'ci', ?, ?, ?, ?)`)
    .run(now, now, HEAD, HEAD, `head:${HEAD}`, now, JSON.stringify({ head: HEAD, running: 0, total: 0 }), now);
  await w.db.prepare("INSERT INTO settings (key, value) VALUES ('core_v2', '1')").run();

  // Item sessions run in the one Kubernetes environment.
  await createEnv(db, { id: "pods", label: "Pods", kind: "kubernetes", slots: 2, settings: { image: "autocraft:test" } }, "op");

  // maint, a maintainer, has a Task Runner online that takes only what maint asks for.
  await w.db.prepare("INSERT INTO access (login, role) VALUES ('maint', 'maintainer')").run();
  const tok = await q.get(q.k.insertInto("main.mcp_tokens").values({ login: "maint", token_hash: "t-maint", label: "test", created_at: now, expires_at: new Date(Date.now() + 86_400_000).toISOString(), kind: "runner", can_run: 1, can_agent: 1 }).returning("id"));
  await q.run(q.k.insertInto("main.remote_helpers").values({ token_id: Number(tok!.id), login: "maint", readiness: "ready", reason: null, harness: "claude", models: JSON.stringify({ top: "claude-opus-4-5", mid: "claude-sonnet-4-5", small: "claude-haiku-4-5" }), reserve: "{}", reported_at: Date.now(), slots: 4, busy: 0, idle_claim_at: Date.now() }));
  await saveUserSettings(db, "maint", { repos: [], manualOnly: true }, "maint");
  const ask = await insertTask(db, {
    item: { repo: "app", number: 1 }, kind: "do", scope: "read-only", pushes: false, instruction: "what does check.sh test?", trigger: {},
    requestedBy: { login: "maint", at: now, via: "github" }, headAtStart: HEAD,
  }, now);
  assert.ok((await taskWork(db, now)).some((t) => t.task.id === ask.id), "an ask on an item waiting for CI is scheduled");

  // The merge pass of the repo, which a request-merge wakes, throws.
  await enqueue(db, [{ item: { repo: "app", number: 1 }, as: null, key: "rm:1", kind: "request-merge", head: HEAD }], now);
  const gh = greenQuerier();
  const merge = { run: async () => { throw new Error("the batch did not form"); } };
  const logs: string[] = [];
  await mergeStep(db, now, { querier: gh, send: async () => ({ ok: true, result: null }), merge: merge as never }, { log: (l) => logs.push(l) });

  assert.equal(gh.asked, 1, "the checks were read once");
  const row = await loadItemRow(db, { repo: "app", number: 1 });
  assert.ok(row, "the item has a row");
  assert.ok(!(row.wait?.kind === "ci" && row.wait.ref === `head:${HEAD}`), `the item no longer waits for CI at its head: ${row.state} ${JSON.stringify(row.wait)}`);
  assert.ok((await taskWork(db, now)).some((t) => t.task.id === ask.id), "the ask is still scheduled");
  assert.ok(logs.some((l) => l.includes("the batch did not form")), "the failed merge pass is logged");
  assert.deepEqual((await loadPassFaults(db)).map((f) => `${f.pass} ${f.repo}`), ["merge app"], "health lists the failed merge pass");

  // A later pass with nothing failing clears it.
  await mergeStep(db, new Date(Date.now() + CI_READ_MS).toISOString(), { querier: gh, send: async () => ({ ok: true, result: null }), merge: { run: async () => ({ events: [], batches: [] }) } as never });
  assert.deepEqual(await loadPassFaults(db), []);
});

test("the CI read's registered period is the one the code uses", () => {
  assert.equal(CORE_TIMERS.find((x) => x.name === "CI read")?.everyMs, CI_READ_MS);
});

test("a PR whose checks all ran skipped is not read again while GitHub's rollup reads SUCCESS", () => {
  const later = Date.now();
  const fetchedAt = new Date(later - 2 * CI_READ_MS).toISOString();
  const row = { repo: "app", number: 1, waitKind: "access", waitRef: null, head: HEAD, ciState: "SUCCESS", checksHead: HEAD, overall: "none", mergeable: "MERGEABLE", fetchedAt, anyChecks: true };
  assert.equal(ciReadIsDue(row, later), false, "skipped-only checks match a SUCCESS rollup");
  assert.equal(ciReadIsDue({ ...row, anyChecks: false }, later), true, "no stored checks against a SUCCESS rollup is a change");
});

test("a queued PR whose rollup is PENDING only for AutoCraft's own merge check is not read again", () => {
  const later = Date.now();
  const fetchedAt = new Date(later - 2 * CI_READ_MS).toISOString();
  const row = { repo: "app", number: 1, waitKind: "ci", waitRef: "queue:app", head: HEAD, ciState: "PENDING", checksHead: HEAD, overall: "success", mergeable: "MERGEABLE", fetchedAt, anyChecks: true };
  assert.equal(ciReadIsDue({ ...row, ownPending: true }, later), false, "our in-progress check is the pending one");
  assert.equal(ciReadIsDue(row, later), true, "without our check, PENDING against green is a change");
  assert.equal(ciReadIsDue({ ...row, ownPending: true, overall: "failure" }, later), true, "a stored failure would roll up as FAILURE");
  assert.equal(ciReadIsDue({ ...row, ownPending: true, overall: "pending" }, later), true, "stored pending checks may have gone green behind our check");
});

/** PRs of "app" the CI read may pick: `unread` ones have no stored checks, the others have a reading old enough to be due. */
async function dueItems(w: Awaited<ReturnType<typeof world>>, prs: { n: number; unread?: boolean; approved?: boolean }[]): Promise<void> {
  const now = new Date().toISOString();
  await w.repo();
  for (const { n, unread, approved } of prs) {
    await w.pr(n);
    if (unread) await w.db.prepare("DELETE FROM pr_checks WHERE repo = 'app' AND number = ?").run(n);
    await w.db.prepare(`INSERT INTO item_state (repo, number, kind, state, goal, approved_by, approved_at, approved_via, started_by, started_at, started_via, accepted_head, seen_head, wait_kind, wait_ref, wait_since, wait_detail, updated_at)
      VALUES ('app', ?, 'pr', 'waiting', 'merge', ?, ?, ?, ?, ?, ?, ?, ?, 'ci', ?, ?, ?, ?)`)
      .run(n, approved ? "maint" : null, approved ? now : null, approved ? "github" : null, approved ? "maint" : null, approved ? now : null, approved ? "github" : null, `sha${n}`, `sha${n}`, `head:sha${n}`, now, JSON.stringify({ head: `sha${n}`, running: 0, total: 0 }), now);
  }
}

test("with more PRs due than the per-repo cap, heads never read come before re-reads, and the items AutoCraft works on come first in each", async () => {
  const w = await world();
  const range = (from: number, n: number) => Array.from({ length: n }, (_, i) => from + i);
  await dueItems(w, [
    // Re-reads of approved PRs waiting on CI, more than the cap: they are due again every period.
    ...range(101, CI_READ_PER_REPO + 10).map((n) => ({ n, approved: true })),
    // Heads never read: plain PRs, and one approved PR with a higher number than all of them.
    ...range(1, 100).map((n) => ({ n, unread: true })),
    { n: 300, unread: true, approved: true },
  ]);
  const later = new Date(Date.now() + 86_400_000).toISOString();
  const picked = (await ciReadDue(w.db as unknown as Db, later)).get("app")!.map((r) => r.number);
  assert.equal(picked.length, CI_READ_PER_REPO, "the cap holds");
  assert.equal(picked[0], 300, "the approved PR whose head was never read is read first");
  assert.ok(picked.slice(1).every((n) => n <= 100), "no re-read takes the place of a head that was never read");

  // With fewer unread heads than the cap, the re-reads fill the rest, approved ones in number order.
  await w.db.prepare("DELETE FROM item_state WHERE repo = 'app' AND number BETWEEN 6 AND 100").run();
  await w.db.prepare("DELETE FROM item_state WHERE repo = 'app' AND number = 300").run();
  const rest = (await ciReadDue(w.db as unknown as Db, later)).get("app")!.map((r) => r.number);
  assert.deepEqual(rest.slice(0, 5), [1, 2, 3, 4, 5], "the unread heads come first");
  assert.equal(rest.length, CI_READ_PER_REPO);
  assert.ok(rest.slice(5).every((n) => n >= 101), "the re-reads follow");
  w.close();
});

test("a repo read in two parts keeps the part that read when the other fails: it is stored, and the repo's pass reports both", async () => {
  const w = await world();
  const db = w.db as unknown as Db;
  await dueItems(w, Array.from({ length: CHECKS_PER_QUERY + 1 }, (_, i) => ({ n: i + 1, unread: true })));
  const last = CHECKS_PER_QUERY + 1;
  const node = (n: number) => ({
    number: n, state: "OPEN", isDraft: false, headRefOid: `sha${n}`, mergeable: "MERGEABLE", mergeStateStatus: "CLEAN", maintainerCanModify: true, isCrossRepository: false,
    commits: { nodes: [{ commit: { oid: `sha${n}`, checkSuites: { nodes: [] }, statusCheckRollup: { contexts: { nodes: [{ __typename: "CheckRun", name: "build", status: "COMPLETED", conclusion: "SUCCESS", checkSuite: null }] } } } }] },
  });
  const q = {
    spent: 0, remaining: 5000,
    async query(text: string) {
      if (text.includes(`pr${last}:`)) throw new Error("GitHub could not read the second part");
      const numbers = [...text.matchAll(/pr(\d+): pullRequest/g)].map((m) => Number(m[1]));
      return {
        rateLimit: { cost: 1, remaining: 5000, resetAt: new Date(Date.now() + 3_600_000).toISOString() },
        a0: Object.fromEntries(numbers.map((n) => [`pr${n}`, node(n)])),
      };
    },
  };
  const passes = await readCi(db, () => q as never, new Date().toISOString(), () => {}, null);
  assert.equal(passes.length, 1, "one pass entry for the repo");
  assert.equal(passes[0]!.repo, "app");
  assert.equal(passes[0]!.read, CHECKS_PER_QUERY, "the part that read is counted");
  assert.match(passes[0]!.error ?? "", /second part/, "the failed part's error stays in the pass");
  const stored = (await w.rows("SELECT number FROM pr_checks WHERE repo = 'app'")).map((r) => Number(r.number));
  assert.equal(stored.length, CHECKS_PER_QUERY, "the part that read is stored");
  assert.ok(!stored.includes(last), "the failed part's PR has no reading");
  w.close();
});

test("a due PR that GitHub answers as null is an error of its repo's pass, beside the PRs that read", async () => {
  const w = await world();
  const db = w.db as unknown as Db;
  await dueItems(w, [1, 2, 3].map((n) => ({ n, unread: true })));
  const node = (n: number) => ({
    number: n, state: "OPEN", isDraft: false, headRefOid: `sha${n}`, mergeable: "MERGEABLE", mergeStateStatus: "CLEAN", maintainerCanModify: true, isCrossRepository: false,
    commits: { nodes: [{ commit: { oid: `sha${n}`, checkSuites: { nodes: [] }, statusCheckRollup: { contexts: { nodes: [{ __typename: "CheckRun", name: "build", status: "COMPLETED", conclusion: "SUCCESS", checkSuite: null }] } } } }] },
  });
  const q = {
    spent: 0, remaining: 5000,
    async query(text: string) {
      const numbers = [...text.matchAll(/pr(\d+): pullRequest/g)].map((m) => Number(m[1]));
      return {
        rateLimit: { cost: 1, remaining: 5000, resetAt: new Date(Date.now() + 3_600_000).toISOString() },
        a0: Object.fromEntries(numbers.map((n) => [`pr${n}`, n === 3 ? null : node(n)])),
      };
    },
  };
  const passes = await readCi(db, () => q as never, new Date().toISOString(), () => {}, null);
  assert.equal(passes.length, 1, "one pass entry for the repo");
  assert.equal(passes[0]!.read, 2, "the PRs that read are counted");
  assert.match(passes[0]!.error ?? "", /#3\b/, "the pass names the PR that came back null");
  const stored = (await w.rows("SELECT number FROM pr_checks WHERE repo = 'app'")).map((r) => Number(r.number));
  assert.ok(!stored.includes(3), "the null PR has no reading");
  w.close();
});

test("a part of a repo that fails after an earlier part had a null PR keeps the null PR in the repo's error", async () => {
  const w = await world();
  const db = w.db as unknown as Db;
  await dueItems(w, Array.from({ length: CHECKS_PER_QUERY + 1 }, (_, i) => ({ n: i + 1, unread: true })));
  const last = CHECKS_PER_QUERY + 1;
  const node = (n: number) => ({
    number: n, state: "OPEN", isDraft: false, headRefOid: `sha${n}`, mergeable: "MERGEABLE", mergeStateStatus: "CLEAN", maintainerCanModify: true, isCrossRepository: false,
    commits: { nodes: [{ commit: { oid: `sha${n}`, checkSuites: { nodes: [] }, statusCheckRollup: { contexts: { nodes: [{ __typename: "CheckRun", name: "build", status: "COMPLETED", conclusion: "SUCCESS", checkSuite: null }] } } } }] },
  });
  const q = {
    spent: 0, remaining: 5000,
    async query(text: string) {
      if (text.includes(`pr${last}:`)) throw new Error("GitHub could not read the second part");
      const numbers = [...text.matchAll(/pr(\d+): pullRequest/g)].map((m) => Number(m[1]));
      return {
        rateLimit: { cost: 1, remaining: 5000, resetAt: new Date(Date.now() + 3_600_000).toISOString() },
        a0: Object.fromEntries(numbers.map((n) => [`pr${n}`, n === 2 ? null : node(n)])),
      };
    },
  };
  const passes = await readCi(db, () => q as never, new Date().toISOString(), () => {}, null);
  assert.equal(passes.length, 1);
  assert.match(passes[0]!.error ?? "", /#2\b/, "the earlier part's null PR stays in the error");
  assert.match(passes[0]!.error ?? "", /second part/, "the later part's failure is in it too");
  w.close();
});

test("one CI read packs several repos' due PRs into queries of at most the per-query limit; a repo with no known owner fails alone", async () => {
  const w = await world();
  await putRepos(w.db, { name: "lib", visibility: "public", default_branch: "main" });
  const prs = (from: number, n: number) => Array.from({ length: n }, (_, i) => ({ number: from + i }));
  const due = new Map([["app", prs(1, CHECKS_PER_QUERY + 10)], ["lib", prs(1, 5)], ["gone-repo", prs(1, 3)]]);
  const { queries, failed } = readPlan(due);
  assert.deepEqual([...failed.keys()], ["gone-repo"]);
  assert.ok(queries.every((q) => q.reduce((n, p) => n + p.numbers.length, 0) <= CHECKS_PER_QUERY), "no query is over the limit");
  assert.ok(queries.some((q) => new Set(q.map((p) => p.repo)).size > 1), "a query reads more than one repo");
  const read = queries.flat().map((p) => p.numbers.map((n) => `${p.repo}#${n}`)).flat().sort();
  assert.deepEqual(read, ["app", "lib"].flatMap((r) => due.get(r)!.map((x) => `${r}#${x.number}`)).sort(), "every due PR of the readable repos once");
  w.close();
});

test("a CI read cut short at time-up stores what it read, keeps the faults of the repos it left, and starts there next time", async () => {
  const w = await world();
  const db = w.db as unknown as Db;
  // A query's worth of never-read PRs in each of "app" (1..n) and "lib" (n+1..2n): one query each, "app" first by name.
  const n = CHECKS_PER_QUERY;
  await dueItems(w, Array.from({ length: 2 * n }, (_, i) => ({ n: i + 1, unread: true })));
  await putRepos(w.db, { name: "lib", visibility: "public", default_branch: "main" });
  for (const table of ["items", "item_state", "classifications"]) await w.db.prepare(`UPDATE ${table} SET repo = 'lib' WHERE repo = 'app' AND number > ?`).run(n);
  await w.db.prepare("INSERT INTO settings (key, value) VALUES ('core_v2', '1')").run();
  const repoOf = (pr: number): string => (pr > n ? "lib" : "app");
  const asked: string[] = [];
  const q = {
    spent: 0, remaining: 5000,
    async query(text: string) {
      const numbers = [...text.matchAll(/pr(\d+): pullRequest/g)].map((m) => Number(m[1]));
      asked.push(...new Set(numbers.map(repoOf)));
      return {
        rateLimit: { cost: 1, remaining: 5000, resetAt: new Date(Date.now() + 3_600_000).toISOString() },
        a0: Object.fromEntries(numbers.map((pr) => [`pr${pr}`, {
          number: pr, state: "OPEN", isDraft: false, headRefOid: `sha${pr}`, mergeable: "MERGEABLE", mergeStateStatus: "CLEAN", maintainerCanModify: true, isCrossRepository: false,
          commits: { nodes: [{ commit: { oid: `sha${pr}`, checkSuites: { nodes: [] }, statusCheckRollup: { contexts: { nodes: [{ __typename: "CheckRun", name: "build", status: "COMPLETED", conclusion: "SUCCESS", checkSuite: null }] } } } }] },
        }])),
      };
    },
  };
  const storedIn = async (repo: string): Promise<number> => (await w.rows("SELECT number FROM pr_checks WHERE repo = ?", repo)).length;

  // The job's time cannot be read after the first query: that counts as time up, and the first query's answers are kept.
  const passes = await readCi(db, () => q as never, new Date().toISOString(), () => {}, null, { timeUp: async () => { throw new Error("the job row could not be read"); } });
  assert.deepEqual(asked, ["app"], "only the first query is sent");
  assert.deepEqual(passes.map((p) => [p.repo, p.read, p.error ?? null, p.left ?? false]).sort(), [["app", n, null, false], ["lib", 0, null, true]]);
  assert.equal(await storedIn("app"), n, "what was read is stored");
  assert.equal(await storedIn("lib"), 0);
  const later = new Date(Date.now() + 2 * CI_READ_MS).toISOString();
  assert.equal((await ciReadDue(db, later)).get("lib")?.length, n, "the repo left stays due");

  // The next job's time is up before its read: its one query reads the repo left last time, though "app" is due again and comes
  // first by name, and only the repo it did not reach keeps its stored fault.
  for (const repo of ["app", "lib"]) await recordPassFault(db, { pass: "ci", repo, at: T0, error: "an earlier read failed" });
  asked.length = 0;
  await mergeStep(db, later, { querier: q as never, send: async () => ({ ok: true, result: null }), merge: { run: async () => ({ events: [], batches: [] }) } as never }, { timeUp: async () => true });
  assert.deepEqual(asked, ["lib"], "the repo whose readings are oldest is read first");
  assert.equal(await storedIn("lib"), n);
  assert.deepEqual((await loadPassFaults(db)).map((f) => `${f.pass} ${f.repo}`), ["ci app"], "the repo the read did not reach keeps its fault; the one it read clears");
  w.close();
});

test("a merge pass GitHub's rate limit stops is that repo's merge fault, and the other repos' passes go on", async () => {
  const w = await (await world()).repo();
  const db = w.db as unknown as Db;
  const now = new Date().toISOString();
  await putRepos(w.db, { name: "lib", visibility: "public", default_branch: "main" });
  await w.db.prepare("INSERT INTO tracked_repos (name, added_by, added_at, pipeline) VALUES ('lib', 'op', ?, 0)").run(now);
  await w.db.prepare("INSERT INTO settings (key, value) VALUES ('core_v2', '1')").run();
  await enqueue(db, [
    { item: { repo: "app", number: 1 }, as: null, key: "rm:app#1", kind: "request-merge", head: HEAD },
    { item: { repo: "lib", number: 1 }, as: null, key: "rm:lib#1", kind: "request-merge", head: HEAD },
  ], now);
  const ran: string[] = [];
  // A pass the train's reserve error escapes from (the reads of src/merge/train/land.ts and guard.ts let it through): mergeStep records it for that repo only.
  const merge = { run: async (_db: Db, repo: string) => {
    ran.push(repo);
    if (repo === "app") throw new Transient("rate limit reserve: 10 points left, reserve 1000");
    return { events: [], batches: [] };
  } };
  await mergeStep(db, now, { send: async () => ({ ok: true, result: null }), merge: merge as never });
  assert.deepEqual(ran.sort(), ["app", "lib"], "both repos' passes ran");
  assert.deepEqual((await loadPassFaults(db)).map((f) => `${f.pass} ${f.repo}`), ["merge app"], "only the stopped repo has a merge fault");
  w.close();
});
