// A dupes job may add duplicate pairs while a dupes-compare job runs (the two steps share no mutex): the compare job still saves the
// groups it compared, a set that grew meanwhile is not saved as compared, and it comes due again with its new members.
import assert from "node:assert/strict";
import { test } from "node:test";
import { runDupeCompare, type CompareDeps } from "../src/dupes/compare.ts";
import type { CompareIssues, ComparePrs } from "../src/dupes/group.ts";
import { dueSets } from "../src/dupes/plan.ts";
import { loadDupeGroups, loadDupeState, saveComparisons } from "../src/data/triage/index.ts";
import { createToken } from "../src/dash/mcp/tokens.ts";
import { parseStatus, storeStatus } from "../src/remote/helpers.ts";
import { fillEmbedHashes } from "../src/itemhash.ts";
import type { Db } from "./helpers/raw-db.ts";
import { T0, world } from "./world-db.ts";

const hashOf = async (db: Db, n: number): Promise<string> => (await db.get(db.k.selectFrom("items").select("embed_hash").where("repo", "=", "app").where("number", "=", n)))!.embed_hash!;
async function addPair(db: Db, a: number, b: number): Promise<void> {
  await db.run(db.k.insertInto("duplicate_pairs").values({ repo: "app", a, b, a_hash: await hashOf(db, a), b_hash: await hashOf(db, b), similarity: 0.9, verdict: "duplicate", by_operator: 0, created_at: T0 }));
}
/** A ready Task Runner of the maintainer bob, so the model calls have a taker. */
async function runnerOf(db: Db): Promise<void> {
  await db.run(db.k.insertInto("access").values({ login: "bob", role: "maintainer" }));
  const runner = await createToken(db, "bob", "runner", { kind: "runner" });
  await storeStatus(db, runner.row.id, "bob", parseStatus({ slots: 1, busy: 0, readiness: "ready", harness: "claude", models: { top: "opus", small: "haiku" }, reserve: { fiveHour: 0, weekly: 0 } }));
}

test("dupes-compare saves the groups it compared while pairs are added to one of them, and compares the grown group on the next run", async () => {
  const w = await (await world()).repo();
  for (const n of [1, 2, 3, 4, 5]) await w.issue(n, { title: `crash ${n}` });
  await fillEmbedHashes(w.db);
  await runnerOf(w.db);
  await addPair(w.db, 1, 2);
  await addPair(w.db, 4, 5);
  let during: (() => Promise<void>) | null = async () => { await addPair(w.db, 2, 3); };
  const asked: string[] = [];
  const deps: CompareDeps = {
    fetchDiff: async () => ({ ok: false, error: "no diff" }) as never,
    now: () => new Date(),
    ask: (async (_id: string, _model: string, input: ComparePrs | CompareIssues) => {
      asked.push(input.ref);
      const numbers = ("issues" in input ? input.issues : input.prs).map((i) => Number(i.ref.slice(1)));
      // The first set to be asked about gets a pair added to it, as a dupes job running beside this one would.
      if (during && numbers.includes(1)) { const f = during; during = null; await f(); }
      const keep = numbers[0]!;
      const text = JSON.stringify({ keep, reason: "oldest", summary: null, why: null, others: numbers.filter((n) => n !== keep).map((number) => ({ number, adds: [] })) });
      return { text, usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, cost: null } };
    }) as CompareDeps["ask"],
  };

  const first = await runDupeCompare(w.db, {}, () => {}, deps);
  assert.equal(first.compared, 2, "both sets were compared by the model");
  const roles = async () => Object.fromEntries((await loadDupeGroups(w.db, { repo: "app" })).flatMap((g) => g.items.map((i) => [i.number, i.role])));
  assert.deepEqual(await roles(), { 4: "keep", 5: "close" }, "the group nothing touched is saved with its roles");
  assert.ok(!Object.keys(await roles()).some((n) => [1, 2, 3].includes(Number(n))), "the group that grew is not saved as compared: its answer is for the set before");
  const due = dueSets(await loadDupeState(w.db), Date.now()).sets;
  assert.deepEqual(due.map((s) => s.members.map((m) => m.number)), [[1, 2, 3]], "the grown set is due again with its new member");

  const second = await runDupeCompare(w.db, {}, () => {}, deps);
  assert.equal(second.compared, 1);
  assert.deepEqual(await roles(), { 1: "keep", 2: "close", 3: "close", 4: "keep", 5: "close" });
  assert.equal(asked.filter((r) => r.includes("1+2+3")).length, 1, "the grown set was asked about once, on the second run");
});

test("a comparison stored by another writer while a dupes-compare job runs is kept, and the job stores the sets nobody touched", async () => {
  const w = await (await world()).repo();
  for (const n of [1, 2, 3, 4]) await w.issue(n, { title: `crash ${n}` });
  await fillEmbedHashes(w.db);
  await runnerOf(w.db);
  await addPair(w.db, 1, 2);
  await addPair(w.db, 3, 4);
  const [mine] = dueSets(await loadDupeState(w.db), Date.now()).sets.filter((s) => s.members.some((m) => m.number === 1));
  let during: (() => Promise<void>) | null = async () => {
    await saveComparisons(w.db, [{ repo: "app", key: mine!.key, kind: "issue", members: [1, 2], hash: mine!.hash, kept: 2, source: "model", model: "other", reason: "theirs", result: null, error: null, attempts: 0, at: new Date().toISOString(), summary: null, why: null, sizes: null, heads: null }]);
  };
  const deps: CompareDeps = {
    fetchDiff: async () => ({ ok: false, error: "no diff" }) as never,
    now: () => new Date(),
    ask: (async (_id: string, _model: string, input: ComparePrs | CompareIssues) => {
      const numbers = ("issues" in input ? input.issues : input.prs).map((i) => Number(i.ref.slice(1)));
      if (during && numbers.includes(1)) { const f = during; during = null; await f(); }
      const keep = Math.min(...numbers);
      return { text: JSON.stringify({ keep, reason: "oldest", summary: null, why: null, others: numbers.filter((n) => n !== keep).map((number) => ({ number, adds: [] })) }), usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, cost: null } };
    }) as CompareDeps["ask"],
  };
  assert.equal((await runDupeCompare(w.db, {}, () => {}, deps)).compared, 2);
  const kept = Object.fromEntries((await w.rows("SELECT key, kept, model FROM dupe_comparisons WHERE repo = 'app'")).map((r) => [r.key, r]));
  assert.equal(kept[mine!.key]!.model, "other", "the other writer's comparison stays");
  assert.equal(Object.keys(kept).length, 2, "the untouched set's comparison is stored");
  const roles = Object.fromEntries((await loadDupeGroups(w.db, { repo: "app" })).flatMap((g) => g.items.map((i) => [i.number, i.role])));
  assert.deepEqual(roles, { 1: "close", 2: "keep", 3: "keep", 4: "close" }, "the groups follow the comparisons as stored");
});
