// The round-trip budget of a duplicate compare job (src/dupes/compare.ts runDupeCompare): every due set of duplicate issues is
// compared by a model call. The job reads the due sets and their members at its start, in one wave; stores the usage and
// comparisons of every FLUSH_SETS finished sets in one write; and at its end reads the edges and stored groups in one wave and writes
// the groups of the repos whose groups changed in one write. So a job costs a fixed amount per FLUSH_SETS sets, however many repos
// have groups.
import assert from "node:assert/strict";
import { test } from "node:test";
import { FLUSH_SETS, runDupeCompare, type CompareDeps } from "../../src/dupes/compare.ts";
import type { CompareIssues, ComparePrs } from "../../src/dupes/group.ts";
import { loadDupeGroups } from "../../src/data/triage/index.ts";
import { createToken } from "../../src/dash/mcp/tokens.ts";
import { parseStatus, storeStatus } from "../../src/remote/helpers.ts";
import { fillEmbedHashes } from "../../src/itemhash.ts";
import { T0, world } from "../world-db.ts";
import { putRepos } from "../helpers/repos.ts";
import type { Db } from "../helpers/raw-db.ts";
import { setRepoSwitches } from "../../src/data/control/index.ts";
import { asJob, expectBudget } from "./budget.ts";

/**
 * Statements and round trips each further set adds: none of the job's own. The pool that runs the model calls reads the Task
 * Runners' room again when the calls it started move the counters it watches (src/classify/run.ts pool), a few times per hundred
 * calls.
 */
const PER_SET = 0.05;
/** Statements each further FLUSH_SETS sets add: the write of their usage and comparisons. */
const PER_FLUSH = 2;
/** Round trips each further FLUSH_SETS sets add on Postgres: that write. */
const TRIPS_PER_FLUSH = 1;

/** A fake model that keeps the lowest member of every set. */
const deps: CompareDeps = {
  fetchDiff: async () => ({ ok: false, error: "no diff" }) as never,
  now: () => new Date(),
  ask: (async (_id: string, _model: string, input: ComparePrs | CompareIssues) => {
    const numbers = ("issues" in input ? input.issues : input.prs).map((i) => Number(i.ref.slice(1)));
    const keep = Math.min(...numbers);
    const text = JSON.stringify({ keep, reason: "oldest", summary: null, why: null, others: numbers.filter((n) => n !== keep).map((number) => ({ number, adds: [] })) });
    return { text, usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, cost: null } };
  }) as CompareDeps["ask"],
};

/** k sets of two open issues joined by a duplicate pair, set i in repo `${prefix}${i}`, which is tracked with its switch on. */
async function sets(db: Db, prefix: string, k: number): Promise<void> {
  const repos = Array.from({ length: k }, (_, i) => `${prefix}${i}`);
  await putRepos(db, repos.map((name) => ({ name, visibility: "public", default_branch: "main" })));
  await db.run(db.k.insertInto("tracked_repos").values(repos.map((name) => ({ name, added_by: "t", added_at: T0, pipeline: 0 }))));
  await setRepoSwitches(db, repos.map((repo) => ({ repo, on: true })), "t");
  await db.run(db.k.insertInto("items").values(repos.flatMap((repo, i) => [1, 2].map((number) => ({
    repo, number, kind: "issue", state: "OPEN", title: `crash ${i}`, body: `when ${i} is empty`, author: "someone", created_at: T0, updated_at: T0,
  })))));
  await fillEmbedHashes(db);
  const hashes = new Map((await db.all(db.k.selectFrom("items").select(["repo", "number", "embed_hash"]).where("repo", "in", repos))).map((r) => [`${r.repo}#${r.number}`, r.embed_hash!]));
  await db.run(db.k.insertInto("duplicate_pairs").values(repos.map((repo) => ({
    repo, a: 1, b: 2, a_hash: hashes.get(`${repo}#1`)!, b_hash: hashes.get(`${repo}#2`)!, similarity: 0.9, verdict: "duplicate", by_operator: 0, created_at: T0,
  }))));
}

test("a duplicate compare job costs a fixed amount, however many sets and repos it covers", async () => {
  // k repos whose sets were compared by an earlier job, and k repos with a set due: the job compares the k sets due and stores
  // their groups; the groups of the other k repos stay as they are.
  await expectBudget("dupes compare", async (k) => {
    const w = await (await world()).repo();
    const { db } = w;
    // Room for every call at once, so the pool starts them all in one round.
    for (const login of ["bob", "carol"]) {
      await db.run(db.k.insertInto("access").values({ login, role: "maintainer" }));
      const runner = await createToken(db, login, "runner", { kind: "runner" });
      await storeStatus(db, runner.row.id, login, parseStatus({ slots: 60, busy: 0, readiness: "ready", harness: "claude", models: { top: "opus", small: "haiku" }, reserve: { fiveHour: 0, weekly: 0 } }));
    }
    await sets(db, "old", k);
    assert.equal((await runDupeCompare(db, {}, () => {}, deps)).compared, k);
    await sets(db, "new", k);
    return {
      db, file: w.file,
      run: async (on) => assert.equal((await asJob(on, () => runDupeCompare(on, {}, () => {}, deps))).compared, k, "every set due is compared by the model"),
      close: async () => assert.equal((await loadDupeGroups(db)).length, 2 * k, "every repo's group is stored"),
    };
  }, { perUnit: PER_SET, chunk: FLUSH_SETS, perChunk: PER_FLUSH, tripsPerChunk: TRIPS_PER_FLUSH });
});
